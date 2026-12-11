const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function computeBufferHash(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function extractCloudinaryPublicId(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string' || !imageUrl.includes('res.cloudinary.com')) {
    return null;
  }
  try {
    const cleanUrl = imageUrl.split('?')[0];
    const urlParts = cleanUrl.split('/');
    const uploadIndex = urlParts.indexOf('upload');
    if (uploadIndex === -1) return null;

    let publicIdParts = urlParts.slice(uploadIndex + 1);
    // Skip any transformation segments before version or folder
    const versionIdx = publicIdParts.findIndex(part => /^v\d+$/.test(part));
    if (versionIdx !== -1) {
      publicIdParts = publicIdParts.slice(versionIdx + 1);
    }

    const fullFilename = publicIdParts.join('/');
    const lastDot = fullFilename.lastIndexOf('.');
    return lastDot !== -1 ? fullFilename.substring(0, lastDot) : fullFilename;
  } catch (err) {
    return null;
  }
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanupLocalFile(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch (e) {
      // ignore temp cleanup error
    }
  }
}

/**
 * Uploads an image buffer or file to Cloudinary using SHA-256 deduplication.
 * If another MenuItem already stored the exact same image bytes in Cloudinary,
 * reuses the existing URL instead of creating a duplicate asset.
 */
async function uploadMenuAsset({ filePath, buffer, tenantId, cloudinary, MenuItem }) {
  const fileBuffer = buffer || (filePath ? fs.readFileSync(filePath) : null);
  if (!fileBuffer) {
    return { imageUrl: '', imageHash: null, imagePublicId: null, deduplicated: false };
  }

  const imageHash = computeBufferHash(fileBuffer);

  // 1. Reuse existing Cloudinary asset if identical content hash already exists
  if (MenuItem) {
    const existing = await MenuItem.findOne({
      imageHash,
      image: { $regex: 'res\\.cloudinary\\.com' }
    })
      .select('image imagePublicId imageHash')
      .lean();

    if (existing && existing.image) {
      cleanupLocalFile(filePath);
      return {
        imageUrl: existing.image,
        imageHash,
        imagePublicId: existing.imagePublicId || extractCloudinaryPublicId(existing.image),
        deduplicated: true
      };
    }
  }

  // 2. Upload once to Cloudinary with deterministic hash-based public_id & auto optimization
  if (cloudinary && cloudinary.config().cloud_name && cloudinary.config().api_key) {
    try {
      const folder = tenantId ? `cafe/${tenantId}/menu` : 'cafe/general/menu';
      const publicIdSuffix = `dish_${imageHash.slice(0, 24)}`;

      const result = await new Promise((resolve, reject) => {
        const uploadOptions = {
          folder,
          public_id: publicIdSuffix,
          overwrite: false,
          unique_filename: false,
          transformation: [
            { width: 1000, height: 1000, crop: 'limit', quality: 'auto:good', fetch_format: 'auto' }
          ]
        };

        if (filePath && fs.existsSync(filePath)) {
          cloudinary.uploader.upload(filePath, uploadOptions, (err, res) => {
            if (err) reject(err);
            else resolve(res);
          });
        } else {
          const stream = cloudinary.uploader.upload_stream(uploadOptions, (err, res) => {
            if (err) reject(err);
            else resolve(res);
          });
          stream.end(fileBuffer);
        }
      });

      cleanupLocalFile(filePath);
      return {
        imageUrl: result.secure_url,
        imageHash,
        imagePublicId: result.public_id || `${folder}/${publicIdSuffix}`,
        deduplicated: false
      };
    } catch (err) {
      console.warn('Cloudinary upload failed, falling back to local static URL:', err.message);
    }
  }

  // 3. Local static fallback if Cloudinary isn't available
  if (filePath) {
    return {
      imageUrl: `/uploads/${path.basename(filePath)}`,
      imageHash,
      imagePublicId: null,
      deduplicated: false
    };
  }

  const uploadsDir = path.join(__dirname, '..', 'uploads');
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
  const localName = `dish_${imageHash.slice(0, 16)}.jpg`;
  fs.writeFileSync(path.join(uploadsDir, localName), fileBuffer);
  return {
    imageUrl: `/uploads/${localName}`,
    imageHash,
    imagePublicId: null,
    deduplicated: false
  };
}

/**
 * Deletes a Cloudinary asset ONLY if no remaining MenuItem (or Tenant logo) references it.
 */
async function deleteCloudinaryImageIfUnused({ imageUrl, imagePublicId, excludeItemId, cloudinary, MenuItem, Tenant }) {
  if (!imageUrl || typeof imageUrl !== 'string' || !imageUrl.includes('res.cloudinary.com')) {
    return { deleted: false, reason: 'not_cloudinary' };
  }

  const publicId = imagePublicId || extractCloudinaryPublicId(imageUrl);
  if (!publicId) {
    return { deleted: false, reason: 'no_public_id' };
  }

  try {
    let menuRefCount = 0;
    if (MenuItem) {
      const escapedPid = escapeRegex(publicId);
      const refQuery = {
        ...(excludeItemId ? { _id: { $ne: excludeItemId } } : {}),
        $or: [
          { image: imageUrl },
          { imagePublicId: publicId },
          { image: { $regex: escapedPid } }
        ]
      };
      menuRefCount = await MenuItem.countDocuments(refQuery);
    }

    let tenantRefCount = 0;
    if (Tenant) {
      tenantRefCount = await Tenant.countDocuments({
        $or: [{ logo: imageUrl }, { 'settings.logo': imageUrl }]
      });
    }

    const totalRefs = menuRefCount + tenantRefCount;
    if (totalRefs > 0) {
      console.log(`⏭️ Keeping Cloudinary image [${publicId}] (still used by ${totalRefs} other record(s))`);
      return { deleted: false, reason: 'still_referenced', refCount: totalRefs };
    }

    if (cloudinary && cloudinary.config().cloud_name) {
      console.log(`🗑️ Deleting unused image from Cloudinary: ${publicId}`);
      await cloudinary.uploader.destroy(publicId);
      return { deleted: true, publicId };
    }
    return { deleted: false, reason: 'cloudinary_not_configured' };
  } catch (err) {
    console.error('Cloudinary Image Deletion Error:', err.message);
    return { deleted: false, reason: 'error', error: err.message };
  }
}

module.exports = {
  computeBufferHash,
  extractCloudinaryPublicId,
  cleanupLocalFile,
  uploadMenuAsset,
  deleteCloudinaryImageIfUnused
};
