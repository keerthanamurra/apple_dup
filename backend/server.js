const Message = require('./src/models/Message');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
//const mongoSanitize = require('express-mongo-sanitize');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const path = require('path');
const compression = require('compression');

// ─── Route Imports ───────────────────────────────────────────────────────────
const authRoutes = require('./src/routes/authRoutes');
const messageRoutes = require('./src/routes/messageRoutes');
const resourceRoutes = require('./src/routes/resourceRoutes');
const networkRoutes = require('./src/routes/networkRoutes');
const syncRoutes = require('./src/routes/syncRoutes');

// ─── Custom Middleware ───────────────────────────────────────────────────────
const { errorHandler } = require('./src/middleware/errorMiddleware');

// ─── Background Jobs ─────────────────────────────────────────────────────────
const initCronJobs = require('./src/jobs/cron');

// ─── Logger ──────────────────────────────────────────────────────────────────
const logger = require('./src/utils/logger');

// ─── Load ENV ────────────────────────────────────────────────────────────────
dotenv.config();

// ─── Express + Socket.IO Setup ───────────────────────────────────────────────
const app = express();

const httpServer = http.createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin: '*',
  },
});

// ─── Startup Environment Validation ──────────────────────────────────────────
const DEFAULT_JWT = 'resq-offline-disaster-secret-CHANGE-IN-PRODUCTION';

if (
  process.env.JWT_SECRET === DEFAULT_JWT &&
  process.env.NODE_ENV === 'production'
) {
  logger.error(
    'FATAL: JWT_SECRET is using the default insecure value in production.'
  );
  process.exit(1);
}

if (!process.env.JWT_SECRET) {
  logger.warn(
    'WARNING: JWT_SECRET is not set — using insecure default.'
  );
}

if (!process.env.MONGO_URI) {
  logger.warn(
    'WARNING: MONGO_URI not set — using localhost default.'
  );
}

// ─── Compression ─────────────────────────────────────────────────────────────
app.use(compression());

// ─── Body Parser ─────────────────────────────────────────────────────────────
app.use(
  express.json({
    limit: (req) =>
      req.path.startsWith('/api/sync') ? '1mb' : '10kb',
  })
);

// ─── CORS ────────────────────────────────────────────────────────────────────
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : true,
    credentials: true,
  })
);

// ─── Security Middleware ─────────────────────────────────────────────────────
app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

app.use(
  morgan(
    process.env.NODE_ENV === 'production'
      ? 'combined'
      : 'dev'
  )
);

//app.use(mongoSanitize());

// ─── XSS Sanitisation ────────────────────────────────────────────────────────
app.use((req, _res, next) => {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitiseObject(req.body);
  }
  next();
});

function sanitiseValue(val) {
  if (typeof val === 'string') {
    return val
      .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
      .replace(/javascript\s*:/gi, '');
  }

  if (Array.isArray(val)) return val.map(sanitiseValue);

  if (val !== null && typeof val === 'object') {
    return sanitiseObject(val);
  }

  return val;
}

function sanitiseObject(obj) {
  const clean = {};

  for (const key of Object.keys(obj)) {
    clean[key] = sanitiseValue(obj[key]);
  }

  return clean;
}

// ─── Rate Limiting ───────────────────────────────────────────────────────────
const standardLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: {
    message:
      'Too many requests from this IP, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path.startsWith('/api/sync'),
});

const syncLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: {
    message: 'Sync rate limit exceeded',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api/sync', syncLimiter);
app.use('/api/', standardLimiter);

// ─── Simulator Route ─────────────────────────────────────────────────────────
app.get('/simulator', (req, res) => {
  res.sendFile(path.join(__dirname, 'src', 'views', 'simulator.html'));
});

// ─── Ping Route ──────────────────────────────────────────────────────────────
app.get('/api/ping', (_req, res) => {
  res.json({
    pong: true,
    ts: new Date().toISOString(),
  });
});

// ─── Health Check ────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  const states = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };

  res.json({
    message:
      'Welcome to RESQ Disaster Response API — System Operational 🟢',
    database:
      states[mongoose.connection.readyState] || 'unknown',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// ─── API Routes ──────────────────────────────────────────────────────────────
app.use('/api', authRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/resources', resourceRoutes);
app.use('/api/network', networkRoutes);
app.use('/api/sync', syncRoutes);

// ─── Swagger Docs ────────────────────────────────────────────────────────────
try {
  const swaggerDocument = YAML.load(
    path.join(__dirname, 'swagger.yaml')
  );

  app.use(
    '/api-docs',
    swaggerUi.serve,
    swaggerUi.setup(swaggerDocument)
  );
} catch {
  logger.warn(
    'Swagger YAML could not be loaded — API docs unavailable.'
  );
}

// ─── 404 Handler ─────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
});

// ─── Global Error Handler ────────────────────────────────────────────────────
app.use(errorHandler);

// ─── Socket.IO Events ────────────────────────────────────────────────────────
const { initChatSocket } = require('./src/sockets/chatSocket');
initChatSocket(io);

// ─── Database + Server Bootstrap ────────────────────────────────────────────
const PORT = parseInt(process.env.PORT, 10) || 5000;

const MONGO_URI =
  process.env.MONGO_URI ||
  'mongodb://localhost:27017/resq-disaster-app';

let server;

if (process.env.NODE_ENV !== 'test') {
  mongoose
    .connect(MONGO_URI, {
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000,
    })
    .then(() => {
      logger.info('✅ Connected to MongoDB');

      initCronJobs();

      server = httpServer.listen(
        PORT,
        '0.0.0.0',
        () => {
          logger.info(
            `🚀 RESQ API running on port ${PORT}`
          );

          logger.info(
            `📡 Swagger docs: http://localhost:${PORT}/api-docs`
          );
        }
      );
    })
    .catch((err) => {
      logger.error(
        `❌ MongoDB connection failed: ${err.message}`
      );

      process.exit(1);
    });
}

// ─── Graceful Shutdown ───────────────────────────────────────────────────────
const gracefulShutdown = (signal) => {
  logger.info(
    `${signal} received — shutting down gracefully`
  );

  if (server) {
    server.close(() => {
      mongoose.connection.close().then(() => {
        logger.info('MongoDB connection closed');

        process.exit(0);
      });
    });

    setTimeout(() => process.exit(1), 10000);
  } else {
    process.exit(0);
  }
};

process.on('SIGTERM', () =>
  gracefulShutdown('SIGTERM')
);

process.on('SIGINT', () =>
  gracefulShutdown('SIGINT')
);

module.exports = app;