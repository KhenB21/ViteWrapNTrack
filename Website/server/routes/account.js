const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const multer = require('multer');
const { uploadImage, removeImage } = require('../services/images');
const upload = multer({ storage: multer.memoryStorage() });

// Self-service profile picture upload for the logged-in staff user.
// Distinct from PUT /api/account-management/users/:id (admin editing any user) —
// this route targets req.user.user_id from the JWT, so a staff member can only
// ever update their own row.
router.patch('/profile-picture', upload.single('profilePicture'), async (req, res) => {
  try {
    const userId = req.user.user_id;

    if (!userId) {
      return res.status(403).json({
        success: false,
        message: 'This endpoint is for staff accounts only'
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No file uploaded'
      });
    }

    if (!req.file.mimetype.startsWith('image/')) {
      return res.status(400).json({
        success: false,
        message: 'File must be an image'
      });
    }

    if (req.file.size > 5 * 1024 * 1024) {
      return res.status(400).json({
        success: false,
        message: 'File size must be less than 5MB'
      });
    }

    const uploaded = await uploadImage(req.file.buffer, 'avatars');
    const result = await pool.query(
      `UPDATE staff s SET avatar_url = $1, avatar_public_id = $2 FROM staff prev
       WHERE s.id = $3 AND prev.id = s.id RETURNING prev.avatar_public_id`,
      [uploaded.url, uploaded.public_id, userId]
    );

    if (result.rows.length === 0) {
      removeImage(uploaded.public_id);
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }
    removeImage(result.rows[0].avatar_public_id);

    res.json({
      success: true,
      message: 'Profile picture updated successfully',
      avatar_url: uploaded.url,
      profile_picture_data: null
    });
  } catch (error) {
    console.error('Error updating staff profile picture:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update profile picture'
    });
  }
});

module.exports = router;
