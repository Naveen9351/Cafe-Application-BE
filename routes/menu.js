const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { body, validationResult } = require('express-validator');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const cloudinary = require('cloudinary').v2;
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const MenuItem = require('../models/MenuItem');
const Tenant = require('../models/Tenant');
const { resolveFoodImage, isInvalidOrDefaultFoodUrl } = require('../utils/foodImageResolver');
const {
  uploadMenuAsset,
  deleteCloudinaryImageIfUnused,
  extractCloudinaryPublicId,
  cleanupLocalFile
} = require('../utils/cloudinaryMediaManager');
const { computeTenantMenuAvailability } = require('../utils/availabilityEngine');
const { evaluateOperatingStatus } = require('../utils/operatingHours');

// Configure Cloudinary
try {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
} catch (err) {
  console.error("Cloudinary config error:", err);
}

// Multer configuration
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadPath = path.join(__dirname, '../uploads');
    if (!fs.existsSync(uploadPath)) {
      fs.mkdirSync(uploadPath, { recursive: true });
    }
    cb(null, uploadPath);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'dish-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'), false);
    }
  }
});

// Helper to upload dish image with SHA-256 deduplication and local fallback
const uploadDishImage = async (filePath, tenantId) => {
  return uploadMenuAsset({
    filePath,
    tenantId,
    cloudinary,
    MenuItem
  });
};

// GET Public Menu (Filter by Tenant)
router.get('/', async (req, res) => {
  try {
    const { tenantId, category, categoryId, search, includeUnavailable, includePosOnly } = req.query;

    let query = {};
    if (includeUnavailable !== 'true') {
      query.isAvailable = true;
    }

    // Open Menu vs Public QR Menu:
    // Open Menu (cigarettes, off-menu counter items) is strictly hidden from customer QR code menu!
    // Night Menu is visible to customers based on shift/timing!
    if (includePosOnly !== 'true') {
      // Validate Tenant Subscription & Operating Hours for Customer QR Menu
      if (tenantId && mongoose.Types.ObjectId.isValid(tenantId)) {
        const tenant = await Tenant.findById(tenantId).select('subscription status settings.operatingHours').lean();
        if (tenant) {
          const isSubActive = tenant.subscription && tenant.subscription.isActive !== false;
          const isExpired = tenant.subscription && tenant.subscription.endDate && new Date() > new Date(tenant.subscription.endDate);
          const isTenantSuspended = tenant.status === 'inactive' || tenant.status === 'suspended';

          if (!isSubActive || isExpired || isTenantSuspended) {
            return res.status(403).json({
              error: 'QR ordering service for this restaurant is temporarily paused. Please contact the staff at the counter.',
              isServicePaused: true
            });
          }

          const opStatus = evaluateOperatingStatus(tenant.settings?.operatingHours);
          if (opStatus.isClosed) {
            return res.status(403).json({
              error: opStatus.message,
              isServicePaused: true,
              isCafeClosed: true,
              operatingStatus: opStatus
            });
          }
        }
      }

      query.$and = query.$and || [];
      query.$and.push({
        isOpenMenu: { $ne: true },
        isPosOnly: { $ne: true }
      });
      // Shift-based availability filter for customer QR menu
      if (req.query.shift === 'day') {
        query.$and.push({ shiftAvailability: { $ne: 'night_only' } });
      } else if (req.query.shift === 'night') {
        query.$and.push({ shiftAvailability: { $ne: 'day_only' } });
      }
    } else {
      // For POS / Owner terminal: allow quick filtering by menu type
      if (req.query.isOpenMenuOnly === 'true') {
        query.$or = [{ isOpenMenu: true }, { isPosOnly: true }];
      } else if (req.query.isNightMenuOnly === 'true') {
        query.$or = [
          { shiftAvailability: 'night_only' },
          { isNightMenu: true },
          { nightPrice: { $gt: 0 } }
        ];
      }
    }

    if (tenantId) query.tenantId = tenantId;

    const filterCat = categoryId || category;
    if (filterCat && filterCat !== 'all') {
      query.$or = [{ categoryId: filterCat }, { category: filterCat }];
    }

    if (search) {
      query.name = { $regex: search, $options: 'i' };
    }

    let rawItems = await MenuItem.find(query).sort({ category: 1, name: 1 }).lean();
    

    
    // Auto-repair items with missing, broken, pollinations, or legacy egg-bowl default images
    const items = rawItems.map(item => {
      if (isInvalidOrDefaultFoodUrl(item.image)) {
        item.image = resolveFoodImage(item.name, item.category, item.isVeg !== false);
        MenuItem.updateOne({ _id: item._id }, { image: item.image, imageHash: null, imagePublicId: null }).exec().catch(() => {});
      }
      if (!item.categoryId && item.category) {
        item.categoryId = String(item.category).toLowerCase().trim().replace(/\s+/g, '-');
      }
      return item;
    });

    // Deduplicate items so identical dishes (by id or name+category) are never returned multiple times
    const seen = new Set();
    const uniqueItems = [];
    for (const item of items) {
      const idKey = String(item._id || item.id || '');
      const nameCatKey = `${String(item.name || '').toLowerCase().trim()}__${String(item.category || '').toLowerCase().trim()}`;
      if (idKey && seen.has(idKey)) continue;
      if (nameCatKey && seen.has(nameCatKey)) continue;
      if (idKey) seen.add(idKey);
      if (nameCatKey) seen.add(nameCatKey);
      uniqueItems.push(item);
    }

    // Attach real-time stock availability (accounting for Cart Holds & Pending Orders)
    if (tenantId && mongoose.Types.ObjectId.isValid(tenantId) && uniqueItems.length > 0) {
      try {
        const { items: availMap } = await computeTenantMenuAvailability(tenantId, {
          excludeSessionId: req.query.sessionId || null
        });
        for (const item of uniqueItems) {
          const info = availMap[String(item._id)];
          if (info) {
            item.isStockOut = Boolean(info.isOutOfStock);
            item.variantAvailability = info.variants || {};
            item.maxPortions = info.maxPortions;
          } else {
            item.isStockOut = false;
            item.variantAvailability = {};
            item.maxPortions = null;
          }
        }
      } catch (availErr) {
        console.warn('Availability enrichment warning:', availErr.message);
      }
    }

    res.json(uniqueItems);
  } catch (err) {
    console.error('Get menu error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST Add Item (Admin only)
router.post(
  '/',
  [
    auth,
    checkRole(['admin', 'super_admin', 'manager']),
    upload.single('image'),
    body('name').trim().notEmpty().withMessage('Dish name is required'),
    body('price').isFloat({ min: 0 }).withMessage('Price must be a valid positive number'),
    body('category').trim().notEmpty().withMessage('Category is required')
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    try {
      const { name, description, price, category, categoryId: rawCatId, isVeg, isAvailable } = req.body;
      const categoryId = rawCatId || (category ? String(category).toLowerCase().trim().replace(/\s+/g, '-') : 'general');
      const numPrice = Math.round(Number(price));
      if (isNaN(numPrice) || numPrice < 0) {
        return res.status(400).json({ error: 'Price must be a valid integer number' });
      }

      // Parse & Validate Open Menu and Shift Availability
      const isOpenMenu = req.body.isOpenMenu === 'true' || req.body.isOpenMenu === true || req.body.isPosOnly === 'true' || req.body.isPosOnly === true;
      const shiftAvailability = ['all_day', 'day_only', 'night_only'].includes(req.body.shiftAvailability)
        ? req.body.shiftAvailability
        : (req.body.isNightMenu === 'true' || req.body.isNightMenu === true ? 'night_only' : 'all_day');
      const nightPrice = req.body.nightPrice !== undefined && req.body.nightPrice !== '' && !isNaN(Number(req.body.nightPrice))
        ? Math.round(Number(req.body.nightPrice))
        : undefined;

      // Parse & Validate Discount
      let discountObj = { isDiscounted: false, type: 'percentage', value: 0 };
      if (req.body.discount) {
        try {
          const parsed = typeof req.body.discount === 'string' ? JSON.parse(req.body.discount) : req.body.discount;
          discountObj.isDiscounted = Boolean(parsed.isDiscounted);
          discountObj.type = parsed.type === 'amount' ? 'amount' : 'percentage';
          discountObj.value = Number(parsed.value) || 0;
        } catch (e) {
          // ignore parse error
        }
      }

      if (discountObj.isDiscounted) {
        if (discountObj.value <= 0) {
          return res.status(400).json({ error: 'Discount value must be greater than 0' });
        }
        if (discountObj.type === 'percentage' && discountObj.value >= 100) {
          return res.status(400).json({ error: 'Percentage discount must be less than 100%' });
        }
        if (discountObj.type === 'amount' && discountObj.value >= numPrice) {
          return res.status(400).json({ error: `Discount amount (₹${discountObj.value}) must be less than the original price (₹${numPrice})` });
        }
      }

      const itemTenantId = req.body.tenantId || req.headers['x-tenant-id'] || req.tenantId || req.user?.tenantId || '6a762ef86c9d5c8be315f10a';
      const parsedIsVeg = isVeg !== undefined ? (isVeg === 'true' || isVeg === true) : true;

      let imageUrl = req.body.image || '';
      let imageHash = null;
      let imagePublicId = null;

      if (req.file) {
        const uploaded = await uploadDishImage(req.file.path, itemTenantId);
        imageUrl = uploaded.imageUrl;
        imageHash = uploaded.imageHash;
        imagePublicId = uploaded.imagePublicId;
      } else if (imageUrl && imageUrl.includes('res.cloudinary.com')) {
        const matchedRef = await MenuItem.findOne({ image: imageUrl }).select('imageHash imagePublicId').lean();
        imageHash = matchedRef?.imageHash || null;
        imagePublicId = matchedRef?.imagePublicId || extractCloudinaryPublicId(imageUrl);
      }

      if (isInvalidOrDefaultFoodUrl(imageUrl)) {
        imageUrl = resolveFoodImage(name, category, parsedIsVeg);
        imageHash = null;
        imagePublicId = null;
      }

      let variantsArr = [];
      if (req.body.variants) {
        try {
          const parsed = typeof req.body.variants === 'string' ? JSON.parse(req.body.variants) : req.body.variants;
          if (Array.isArray(parsed)) {
            variantsArr = parsed
              .filter(v => v && typeof v === 'object' && v.name && String(v.name).trim())
              .map(v => ({
                name: String(v.name).trim(),
                price: Number(v.price) >= 0 ? Math.round(Number(v.price)) : numPrice
              }));
          }
        } catch (e) {
          console.warn('Variants parse error:', e.message);
        }
      }

      let addonsArr = [];
      if (req.body.addons) {
        try {
          const parsed = typeof req.body.addons === 'string' ? JSON.parse(req.body.addons) : req.body.addons;
          if (Array.isArray(parsed)) {
            addonsArr = parsed
              .filter(a => a && typeof a === 'object' && a.name && String(a.name).trim())
              .map(a => ({
                name: String(a.name).trim(),
                price: Number(a.price) >= 0 ? Math.round(Number(a.price)) : 0
              }));
          }
        } catch (e) {
          console.warn('Addons parse error:', e.message);
        }
      }

      const newItem = new MenuItem({
        tenantId: itemTenantId,
        name: name.trim(),
        description: description ? description.trim() : '',
        price: numPrice,
        category: category.trim(),
        categoryId: String(categoryId).trim(),
        image: imageUrl,
        imageHash,
        imagePublicId,
        isVeg: parsedIsVeg,
        isAvailable: isAvailable !== undefined ? (isAvailable === 'true' || isAvailable === true) : true,
        discount: discountObj,
        variants: variantsArr,
        addons: addonsArr,
        isOpenMenu,
        isPosOnly: isOpenMenu,
        shiftAvailability,
        isNightMenu: shiftAvailability === 'night_only' || (Boolean(nightPrice) && nightPrice > 0),
        nightPrice
      });

      await newItem.save();
      res.status(201).json(newItem);

    } catch (err) {
      console.error('Add menu item error:', err);
      res.status(500).json({ error: 'Server error: ' + err.message });
    }
  }
);

// POST Bulk Insert Menu Items (From AI Menu Card Extraction or Bulk CSV)
router.post(
  '/bulk',
  [auth, checkRole(['admin', 'super_admin', 'manager'])],
  async (req, res) => {
    try {
      const rawItems = Array.isArray(req.body.items) ? req.body.items : (Array.isArray(req.body) ? req.body : []);
      if (!rawItems || rawItems.length === 0) {
        return res.status(400).json({ error: 'No menu items provided for bulk insert' });
      }

      const tenantId = req.body.tenantId || req.headers['x-tenant-id'] || req.tenantId || req.user?.tenantId || '6a762ef86c9d5c8be315f10a';

      const validDocs = [];
      for (const item of rawItems) {
        if (!item || !item.name) continue;
        const name = String(item.name).trim();
        if (!name) continue;

        let numPrice = Math.round(Number(item.price));
        if (isNaN(numPrice) || numPrice < 0) numPrice = 0;

        let category = item.category ? String(item.category).trim() : 'General';
        const unicodeSlug = category.toLowerCase().trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{M}\p{N}\-_]+/gu, '');
        let categoryId = item.categoryId ? String(item.categoryId).trim() : (unicodeSlug && unicodeSlug !== '-' ? unicodeSlug : category.toLowerCase());
        
        let isVeg = true;
        if (item.type !== undefined) {
          isVeg = String(item.type).toLowerCase() === 'veg';
        } else if (item.isVeg !== undefined) {
          isVeg = item.isVeg === true || item.isVeg === 'true';
        }

        let prepTime = 15;
        if (item.preparationTime) {
          const pt = parseInt(item.preparationTime, 10);
          if (!isNaN(pt) && pt > 0) prepTime = pt;
        }

        let imageUrl = item.image || '';
        if (isInvalidOrDefaultFoodUrl(imageUrl)) {
          imageUrl = resolveFoodImage(name, category, isVeg);
        }

        validDocs.push({
          tenantId,
          name,
          description: item.description ? String(item.description).trim() : `Fresh and delicious ${name} prepared to order.`,
          price: numPrice,
          category,
          categoryId,
          image: imageUrl,
          isVeg,
          isAvailable: item.isAvailable !== false,
          preparationTime: prepTime,
          discount: item.discount || { isDiscounted: false, type: 'percentage', value: 0 },
          variants: Array.isArray(item.variants) ? item.variants : [],
          addons: Array.isArray(item.addons) ? item.addons : []
        });
      }

      if (validDocs.length === 0) {
        return res.status(400).json({ error: 'No valid items found to insert' });
      }

      const inserted = await MenuItem.insertMany(validDocs);

      console.log(`✅ Bulk inserted ${inserted.length} menu items for tenant ${tenantId}`);

      // Auto-register and persist new categories in Tenant.settings.categories
      if (tenantId) {
        try {
          const tenant = await Tenant.findById(tenantId);
          if (tenant) {
            if (!tenant.settings) tenant.settings = {};
            if (!Array.isArray(tenant.settings.categories)) tenant.settings.categories = [];

            const existingKeys = new Set(
              tenant.settings.categories.map(c => (c.name || c.id || '').toLowerCase().trim())
            );

            let addedAny = false;
            for (const doc of validDocs) {
              const catName = (doc.category || '').trim();
              if (catName && !existingKeys.has(catName.toLowerCase()) && !existingKeys.has(doc.categoryId.toLowerCase())) {
                existingKeys.add(catName.toLowerCase());
                existingKeys.add(doc.categoryId.toLowerCase());
                tenant.settings.categories.push({
                  id: doc.categoryId,
                  name: catName,
                  icon: 'UtensilsCrossed'
                });
                addedAny = true;
              }
            }

            if (addedAny) {
              tenant.markModified('settings');
              await tenant.save();
              console.log(`✨ Successfully synchronized new categories for tenant ${tenantId}`);
            }
          }
        } catch (catSyncErr) {
          console.warn('Category sync warning during bulk menu insert:', catSyncErr.message);
        }
      }

      res.status(201).json({
        success: true,
        count: inserted.length,
        items: inserted
      });
    } catch (err) {
      console.error('Bulk menu insert error:', err);
      res.status(500).json({ error: 'Server error: ' + err.message });
    }
  }
);

// PUT Update Item
router.put('/:id', [auth, checkRole(['admin', 'super_admin', 'manager'])], upload.single('image'), async (req, res) => {
  try {
    const { name, description, price, category, categoryId: rawCatId, isVeg, isAvailable } = req.body;
      const categoryId = rawCatId || (category ? String(category).toLowerCase().trim().replace(/\s+/g, '-') : 'general');
    let updateData = {};

    if (name !== undefined) updateData.name = String(name).trim();
    if (description !== undefined) updateData.description = String(description).trim();
    if (category !== undefined) {
      updateData.category = String(category).trim();
      if (!req.body.categoryId) updateData.categoryId = String(category).toLowerCase().trim().replace(/\s+/g, '-');
    }
    if (req.body.categoryId !== undefined) updateData.categoryId = String(req.body.categoryId).trim();
    if (isVeg !== undefined) updateData.isVeg = (isVeg === 'true' || isVeg === true);
    if (isAvailable !== undefined) updateData.isAvailable = (isAvailable === 'true' || isAvailable === true);
    if (req.body.isOpenMenu !== undefined || req.body.isPosOnly !== undefined) {
      const openVal = req.body.isOpenMenu !== undefined 
        ? (req.body.isOpenMenu === 'true' || req.body.isOpenMenu === true)
        : (req.body.isPosOnly === 'true' || req.body.isPosOnly === true);
      updateData.isOpenMenu = openVal;
      updateData.isPosOnly = openVal;
    }
    if (req.body.shiftAvailability !== undefined) {
      if (['all_day', 'day_only', 'night_only'].includes(req.body.shiftAvailability)) {
        updateData.shiftAvailability = req.body.shiftAvailability;
        updateData.isNightMenu = req.body.shiftAvailability === 'night_only';
      }
    } else if (req.body.isNightMenu !== undefined) {
      const isNight = (req.body.isNightMenu === 'true' || req.body.isNightMenu === true);
      updateData.isNightMenu = isNight;
      if (isNight && (!updateData.shiftAvailability || updateData.shiftAvailability === 'all_day')) {
        updateData.shiftAvailability = 'night_only';
      }
    }
    if (req.body.nightPrice !== undefined) {
      updateData.nightPrice = req.body.nightPrice !== '' && !isNaN(Number(req.body.nightPrice)) ? Math.round(Number(req.body.nightPrice)) : null;
      if (updateData.nightPrice > 0) updateData.isNightMenu = true;
    }

    if (price !== undefined) {
      const numPrice = Math.round(Number(price));
      if (isNaN(numPrice) || numPrice < 0) {
        return res.status(400).json({ error: 'Price must be a non-negative integer' });
      }
      updateData.price = numPrice;
    }

    // Handle Discount
    if (req.body.discount !== undefined) {
      let discountObj = { isDiscounted: false, type: 'percentage', value: 0 };
      try {
        const parsed = typeof req.body.discount === 'string' ? JSON.parse(req.body.discount) : req.body.discount;
        discountObj.isDiscounted = Boolean(parsed.isDiscounted);
        discountObj.type = parsed.type === 'amount' ? 'amount' : 'percentage';
        discountObj.value = Number(parsed.value) || 0;
      } catch (e) {
        // ignore parse error
      }

      const effectivePrice = updateData.price !== undefined ? updateData.price : (await MenuItem.findById(req.params.id))?.price || 0;

      if (discountObj.isDiscounted) {
        if (discountObj.value <= 0) {
          return res.status(400).json({ error: 'Discount value must be greater than 0' });
        }
        if (discountObj.type === 'percentage' && discountObj.value >= 100) {
          return res.status(400).json({ error: 'Percentage discount must be less than 100%' });
        }
        if (discountObj.type === 'amount' && discountObj.value >= effectivePrice) {
          return res.status(400).json({ error: `Discount amount (₹${discountObj.value}) must be less than original price (₹${effectivePrice})` });
        }
      }
      updateData.discount = discountObj;
    }

    // Handle Variants / Labels & Pricing
    if (req.body.variants !== undefined) {
      let variantsArr = [];
      try {
        const parsed = typeof req.body.variants === 'string' ? JSON.parse(req.body.variants) : req.body.variants;
        if (Array.isArray(parsed)) {
          variantsArr = parsed
            .filter(v => v && typeof v === 'object' && v.name && String(v.name).trim())
            .map(v => ({
              name: String(v.name).trim(),
              price: Number(v.price) >= 0 ? Math.round(Number(v.price)) : (updateData.price || 0)
            }));
        }
      } catch (e) {
        console.warn('Variants parse error in update:', e.message);
      }
      updateData.variants = variantsArr;
    }

    // Handle Addons
    if (req.body.addons !== undefined) {
      let addonsArr = [];
      try {
        const parsed = typeof req.body.addons === 'string' ? JSON.parse(req.body.addons) : req.body.addons;
        if (Array.isArray(parsed)) {
          addonsArr = parsed
            .filter(a => a && typeof a === 'object' && a.name && String(a.name).trim())
            .map(a => ({
              name: String(a.name).trim(),
              price: Number(a.price) >= 0 ? Math.round(Number(a.price)) : 0
            }));
        }
      } catch (e) {
        console.warn('Addons parse error in update:', e.message);
      }
      updateData.addons = addonsArr;
    }

    let filter = { _id: req.params.id };
    if (req.tenantId && req.user.role !== 'super_admin') {
      filter.tenantId = req.tenantId;
    }

    const existingItem = await MenuItem.findOne(filter).lean();
    if (!existingItem) {
      cleanupLocalFile(req.file?.path);
      return res.status(404).json({ error: 'Item not found or unauthorized' });
    }

    const nextName = updateData.name !== undefined ? updateData.name : existingItem.name;
    const nextCategory = updateData.category !== undefined ? updateData.category : existingItem.category;
    const nextIsVeg = updateData.isVeg !== undefined ? updateData.isVeg : (existingItem.isVeg !== false);

    if (req.file) {
      const uploaded = await uploadDishImage(req.file.path, req.tenantId || req.user?.tenantId || existingItem.tenantId);
      updateData.image = uploaded.imageUrl;
      updateData.imageHash = uploaded.imageHash;
      updateData.imagePublicId = uploaded.imagePublicId;
    } else if (req.body.image !== undefined) {
      const rawImg = req.body.image;
      if (isInvalidOrDefaultFoodUrl(rawImg)) {
        updateData.image = resolveFoodImage(nextName, nextCategory, nextIsVeg);
        updateData.imageHash = null;
        updateData.imagePublicId = null;
      } else if (rawImg !== existingItem.image) {
        updateData.image = rawImg;
        if (rawImg.includes('res.cloudinary.com')) {
          const matchedRef = await MenuItem.findOne({ image: rawImg }).select('imageHash imagePublicId').lean();
          updateData.imageHash = matchedRef?.imageHash || null;
          updateData.imagePublicId = matchedRef?.imagePublicId || extractCloudinaryPublicId(rawImg);
        } else {
          updateData.imageHash = null;
          updateData.imagePublicId = null;
        }
      }
    }

    const item = await MenuItem.findOneAndUpdate(
      filter,
      updateData,
      { new: true }
    );

    if (!item) return res.status(404).json({ error: 'Item not found or unauthorized' });

    // Safely delete old Cloudinary asset if image changed/removed AND no other item references it
    if (updateData.image && existingItem.image && existingItem.image !== updateData.image) {
      await deleteCloudinaryImageIfUnused({
        imageUrl: existingItem.image,
        imagePublicId: existingItem.imagePublicId,
        excludeItemId: existingItem._id,
        cloudinary,
        MenuItem,
        Tenant
      });
    }

    res.json(item);

  } catch (err) {
    cleanupLocalFile(req.file?.path);
    console.error('Update item error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

// DELETE Item
router.delete('/:id', [auth, checkRole(['admin', 'super_admin', 'manager'])], async (req, res) => {
  try {
    let filter = { _id: req.params.id };
    if (req.tenantId && req.user.role !== 'super_admin') {
      filter.tenantId = req.tenantId;
    }

    const item = await MenuItem.findOne(filter).lean();
    if (!item) return res.status(404).json({ error: 'Item not found or unauthorized' });

    await MenuItem.deleteOne({ _id: item._id });

    if (item.image) {
      await deleteCloudinaryImageIfUnused({
        imageUrl: item.image,
        imagePublicId: item.imagePublicId,
        excludeItemId: item._id,
        cloudinary,
        MenuItem,
        Tenant
      });
    }

    res.json({ message: 'Item deleted successfully', id: req.params.id });
  } catch (err) {
    console.error('Delete item error:', err);
    res.status(500).json({ error: 'Server error: ' + err.message });
  }
});

module.exports = router;