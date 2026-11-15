const multer = require("multer");
const cloudinary = require('cloudinary').v2;

const express = require('express');
const { createMenuItem, updateMenuItem, updateStock, deleteMenuItem, getMenuForVendor, getMyMenu } = require('../controllers/menuController');
const { protect, authorize } = require('../middleware/auth');

const router = express.Router();


const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    file.mimetype.startsWith("image/")
      ? cb(null, true)
      : cb(new Error("Only image files are allowed")),
});

const uploadMenuImage = async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: "No image uploaded" });
    }

    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader
        .upload_stream(
          {
            folder: "ember/menu",
            transformation: [
              { width: 800, height: 800, crop: "limit", quality: "auto", fetch_format: "auto" },
            ],
          },
          (err, uploaded) => (err ? reject(err) : resolve(uploaded))
        )
        .end(req.file.buffer);
    });

    res.status(201).json({ success: true, data: { url: result.secure_url } });
  } catch (err) {
    next(err);
  }
};

router.post('/', protect, authorize('vendor'), createMenuItem);
router.post("/upload-image", protect, authorize("vendor"), upload.single("image"), uploadMenuImage);
router.get('/vendor/:vendorId', getMenuForVendor);
router.get('/mine', protect, authorize('vendor'), getMyMenu);
router.patch('/:id/stock', protect, authorize('vendor'), updateStock);
router.put('/:id', protect, authorize('vendor'), updateMenuItem);
router.delete('/:id', protect, authorize('vendor'), deleteMenuItem);

module.exports = router;
