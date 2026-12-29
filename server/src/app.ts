import express, { type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import compression from "compression";
import cookieParser from "cookie-parser";
import { rateLimit } from "express-rate-limit";

import { env, clientOrigins } from "./config/env.js";
import authRoutes from "./routes/auth.routes.js";
import userRoutes from "./routes/user.routes.js";
import chatRoutes from "./routes/chat.routes.js";
import messageRoutes from "./routes/message.routes.js";
import mediaRoutes from "./routes/media.routes.js";
import callRoutes from "./routes/call.routes.js";
import { errorHandler } from "./middleware/error.js";

const app = express();

app.set("trust proxy", 1);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        "frame-ancestors": ["'self'", ...clientOrigins],
      },
    },
    frameguard: false,
  })
);

// CORS (supports comma-separated CLIENT_URL allowlist without wildcards)
const allowedOriginSet = new Set(clientOrigins);
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOriginSet.has(origin.replace(/\/+$/, ""))) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-device-name", "x-device-type"],
  })
);

// Download links may carry a session token in the query string; never write it to logs.
morgan.token("safe-url", (req) =>
  (req as Request).originalUrl.replace(/([?&]token=)[^&]*/gi, "$1[redacted]")
);

if (env.NODE_ENV !== "test") {
  app.use(
    morgan(
      env.NODE_ENV === "development"
        ? ":method :safe-url :status :response-time ms"
        : ':remote-addr ":method :safe-url HTTP/:http-version" :status :res[content-length] ":user-agent"'
    )
  );
}

app.use(compression());
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(cookieParser(env.COOKIE_SECRET));

// rate limiter for all api routes
const globalLimiter = rateLimit({
  windowMs: Number(env.RATE_LIMIT_WINDOW_MS),
  limit: Number(env.RATE_LIMIT_MAX_REQUESTS),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests — please try again later.",
  },
});

app.use("/api", globalLimiter);

// (credential/email-specific limiters are attached to the individual auth routes)

// root route
app.get("/", (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    service: "quick-connect-server",
    status: "ok",
    health: "/health",
  });
});

// health check 
app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    env: env.NODE_ENV,
  });
});

// routes
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/chats", chatRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/calls", callRoutes);

// 404 handler
app.use((_req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    message: "Route not found.",
  });
});

// global error handler
app.use(errorHandler);

export default app;
