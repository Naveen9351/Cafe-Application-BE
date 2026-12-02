const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const dotenv = require('dotenv');
const path = require('path');
const fs = require('fs');
const helmet = require('helmet');
const http = require('http');
const socketIo = require('socket.io');
const dns = require('dns');

// Load env vars
dotenv.config();

// Prevent unhandled promise rejections or exceptions from terminating the server process
process.on('uncaughtException', (err) => {
  console.error('⚠️ Uncaught Exception:', err.message, err.stack);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ Unhandled Rejection at:', promise, 'reason:', reason);
});

// Optimize DNS lookup order and configure reliable DNS servers (fixes querySrv ECONNREFUSED on Windows/ISPs)
try {
  dns.setDefaultResultOrder('ipv4first');
  dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);
} catch (err) {
  // Ignore if unsupported in older Node versions
}

// App Setup
const app = express();
const server = http.createServer(app);

// Response timing middleware (attaches X-Response-Time header to all responses)
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (!res.headersSent) {
      res.setHeader('X-Response-Time', `${duration}ms`);
    }
  });
  next();
});

// Middleware
app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (
      origin.includes('localhost') ||
      origin.includes('127.0.0.1') ||
      origin.includes('vercel.app') ||
      origin.includes('onrender.com') ||
      origin.includes('dineviq.com') ||
      origin.includes('dev-dineviq.com') ||
      origin.endsWith('.vercel.app') ||
      origin.endsWith('.onrender.com') ||
      (process.env.FRONTEND_URL && origin === process.env.FRONTEND_URL)
    ) {
      return callback(null, true);
    }
    return callback(null, true);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-auth-token',
    'x-tenant-id',
    'Origin',
    'Accept',
    'X-Requested-With',
    'Cache-Control',
    'cache-control',
    'Pragma',
    'pragma',
    'Expires',
    'expires',
    'If-Modified-Since',
    'x-branch-id',
    'x-customer-token',
    'x-api-key'
  ],
  exposedHeaders: ['X-Response-Time'],
  optionsSuccessStatus: 200
}));

app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), { maxAge: '1d' }));

// Health check endpoint for uptime pingers
app.get('/health', (req, res) => res.status(200).json({ status: 'ok', timestamp: new Date() }));

// Version check endpoint for seamless zero-downtime frontend updates
const SERVER_BOOT_TIME = Date.now();
let feVersion = '1.0.0';
try {
  const fePkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../Cafe-Application-FE/package.json'), 'utf8'));
  feVersion = fePkg.version || '1.0.0';
} catch (e) {}

app.get('/api/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json({
    version: feVersion,
    buildTime: SERVER_BOOT_TIME,
    timestamp: new Date().toISOString()
  });
});

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/menu', require('./routes/menu'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/tenants', require('./routes/tenant'));
app.use('/api/petpooja', require('./routes/petpooja'));
app.use('/api/ai', require('./routes/ai'));
app.use('/api/leads', require('./routes/leads'));
app.use('/api/tables', require('./routes/tables'));
app.use('/api/customer', require('./routes/customerAuth'));
app.use('/api/tickets', require('./routes/tickets'));
app.use('/api/staff', require('./routes/staff'));
app.use('/api/khata', require('./routes/khata'));
app.use('/api/invoices', require('./routes/invoices'));
app.use('/api/whatsapp', require('./routes/whatsapp'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/analytics', require('./routes/analytics'));
app.use('/api/inventory', require('./routes/inventory'));
app.use('/api/recipes', require('./routes/recipes'));
app.use('/api/wastage', require('./routes/wastage'));

// Serve Frontend static build on the same port (unified single-port fullstack)
const clientBuildPath = path.join(__dirname, '../Cafe-Application-FE/build');
const clientIndexPath = path.join(clientBuildPath, 'index.html');
if (fs.existsSync(clientBuildPath)) {
  app.use(express.static(clientBuildPath, {
    setHeaders: (res, filePath) => {
      // Never cache index.html, sw.js, or manifest.json so clients always get latest code immediately
      if (filePath.endsWith('index.html') || filePath.endsWith('sw.js') || filePath.endsWith('manifest.json')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else if (filePath.includes(path.sep + 'static' + path.sep)) {
        // Hashed JS/CSS chunks have content hashes and are safe to cache
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));

  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api') && !req.path.startsWith('/uploads') && !req.path.startsWith('/health')) {
      if (fs.existsSync(clientIndexPath)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        return res.sendFile(clientIndexPath, (err) => {
          if (err && !res.headersSent) {
            next();
          }
        });
      }
    }
    next();
  });
}

// Global error handling middleware (ensures all errors, including Multer errors, return CORS headers and JSON)
app.use((err, req, res, next) => {
  console.error('Unhandled request error:', err);
  if (res.headersSent) {
    return next(err);
  }
  const status = err.status || (err.name === 'MulterError' ? 400 : 500);
  res.status(status).json({
    error: err.message || 'Internal Server Error'
  });
});

// Database Connection with High-Speed Connection Pooling
const seedDatabase = require('./utils/seeder');
const { initProdToDevMirror } = require('./utils/prodToDevMirror');

const mongoURI = process.env.MONGO_URI;

if (!mongoURI) {
  console.error('❌ MONGO_URI is not defined in .env file!');
} else {
  mongoose.connect(mongoURI, {
    maxPoolSize: 50,         // Maintain up to 50 active socket connections
    minPoolSize: 10,         // Keep 10 persistent socket connections warm
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
    family: 4                // Skip IPv6 dual-stack resolution delays
  })
    .then(() => {
      console.log('⚡ MongoDB Connected with High-Speed Connection Pool (min: 10, max: 50)');
      seedDatabase();
      initProdToDevMirror(mongoose.connection);
    })
    .catch(err => console.error('❌ MongoDB Connection Error:', err));
}

// Socket.io Setup
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

global.io = io;

io.on('connection', (socket) => {
  socket.on('joinTenant', (tenantId) => {
    if (tenantId) {
      socket.join(tenantId);
    }
  });
});

const { autoRestoreSavedSessions } = require('./utils/whatsappService');

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`🚀 High-Performance Server running on port ${PORT}`);

  setTimeout(autoRestoreSavedSessions, 6000);
});