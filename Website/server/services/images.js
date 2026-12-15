// Product, bundle, avatar and proof photos live in Cloudinary. The database keeps
// only the link (url) and Cloudinary's id (public_id) — never the picture itself.
// Without CLOUDINARY_URL (local testing) the file is saved to server/uploads instead.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { v2: cloudinary } = require('cloudinary');

const ROOT_FOLDER = 'wrapntrack';
const LOCAL_DIR = path.join(__dirname, '..', 'uploads');
const useCloudinary = () => Boolean(process.env.CLOUDINARY_URL);

// Accepts a Buffer (multer memory file) or a "data:image/...;base64," string.
function toBuffer(input) {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return input;
  if (typeof input === 'string') {
    const m = /^data:([^;]+);base64,(.+)$/s.exec(input);
    return Buffer.from(m ? m[2] : input, 'base64');
  }
  return null;
}

// File type from the first bytes, so the local copy is served with the right type.
function extensionOf(b) {
  if (b[0] === 0x89 && b[1] === 0x50) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b[0] === 0x47 && b[1] === 0x49) return 'gif';
  if (b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return 'bin';
}

/** Uploads one image. Returns { url, public_id } or null when there is no image. */
async function uploadImage(input, folder) {
  const buffer = toBuffer(input);
  if (!buffer || !buffer.length) return null;
  const name = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  if (useCloudinary()) {
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader
        .upload_stream({ folder: `${ROOT_FOLDER}/${folder}`, public_id: name, resource_type: 'image' },
          (err, res) => (err ? reject(err) : resolve(res)))
        .end(buffer);
    });
    return { url: result.secure_url, public_id: result.public_id };
  }
  fs.mkdirSync(LOCAL_DIR, { recursive: true });
  const file = `${folder.replace(/\W+/g, '-')}-${name}.${extensionOf(buffer)}`;
  await fs.promises.writeFile(path.join(LOCAL_DIR, file), buffer);
  return { url: `/uploads/${file}`, public_id: `local:${file}` };
}

/** Deletes an image by its public_id. Never throws. */
function removeImage(publicId) {
  if (!publicId) return;
  if (publicId.startsWith('local:')) {
    fs.rm(path.join(LOCAL_DIR, path.basename(publicId.slice(6))), () => {});
    return;
  }
  if (useCloudinary()) {
    cloudinary.uploader.destroy(publicId).catch((err) => console.error('Cloudinary delete failed:', err.message || err));
  }
}

module.exports = { uploadImage, removeImage, useCloudinary };
