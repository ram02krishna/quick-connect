import { Router } from "express";
import * as mediaController from "../controllers/media.controller.js";
import { authenticate, authenticateWithQueryToken } from "../middleware/auth.js";

const router = Router();

// GET route to get a Cloudinary upload signature
router.get("/signature", authenticate, mediaController.getSignature);

// PATCH route to update user profile avatar URL after direct upload
router.patch("/avatar", authenticate, mediaController.updateAvatarUrl);

// GET route to proxy and download shared media files with original filenames and extensions
router.get("/download", authenticateWithQueryToken, mediaController.downloadFile);

export default router;
