// Proof-of-payment photos go to Cloudinary (folder wrapntrack/payment-proofs) like every other
// picture. The database keeps only payments.proof_url and payments.proof_public_id.
// Without CLOUDINARY_URL (local testing) the photo is saved in server/uploads.
const fs = require('fs/promises');
const path = require('path');
const { uploadImage, removeImage } = require('./images');

const MAX_BYTES = Number(process.env.PAYMENT_PROOF_MAX_BYTES || 5 * 1024 * 1024);
const ALLOWED = ['image/jpeg', 'image/png', 'image/webp'];

function validateProofFile(file) {
  if (!file) return null;
  if (!ALLOWED.includes(file.mimetype)) throw new Error('Proof of payment must be a JPG, PNG, or WebP image');
  if (file.size > MAX_BYTES) throw new Error(`Proof of payment must be ${Math.round(MAX_BYTES / 1024 / 1024)} MB or smaller`);
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (ext && !['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) throw new Error('Proof file extension does not match an allowed image type');
  return true;
}

/** Returns { url, publicId, originalName, mimeType, fileSize }. */
async function uploadPaymentProof({ file }) {
  validateProofFile(file);
  const saved = await uploadImage(file.buffer, 'payment-proofs');
  return { url: saved.url, publicId: saved.public_id, originalName: file.originalname || null, mimeType: file.mimetype, fileSize: file.size };
}

async function deletePaymentProof(publicId) {
  removeImage(publicId);
}

/** The photo's bytes, so the server can hand it only to staff or the order's customer. */
async function getPaymentProofBuffer(url, publicId) {
  if (publicId && publicId.startsWith('local:')) {
    return fs.readFile(path.join(__dirname, '..', 'uploads', path.basename(publicId.slice(6))));
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error('Proof file not found');
  return Buffer.from(await response.arrayBuffer());
}

module.exports = { MAX_BYTES, uploadPaymentProof, deletePaymentProof, getPaymentProofBuffer };
