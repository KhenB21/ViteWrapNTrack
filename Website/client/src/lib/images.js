// Where a picture comes from: the Cloudinary link (image_url) the API sends now,
// or an old inline base64 picture (image_data) if one is still sent.
import api from './api';

export function imageSrc(item, fallbackMime = 'image/jpeg') {
  if (!item) return null;
  const url = item.image_url || item.url;
  if (url) return url.startsWith('/') ? `${api.defaults.baseURL || ''}${url}` : url;
  if (item.image_data) return `data:${item.image_mime || fallbackMime};base64,${item.image_data}`;
  return null;
}

// Profile photo: the Cloudinary link (avatar_url / profile_picture_url) or an old base64 picture.
export function avatarSrc(user) {
  if (!user) return null;
  const url = user.avatar_url || user.profile_picture_url;
  if (url) return url.startsWith('/') ? `${api.defaults.baseURL || ''}${url}` : url;
  const b64 = user.profile_picture_data || user.profile_picture_base64;
  return b64 ? `data:image/jpeg;base64,${b64}` : null;
}

// Showcase bundle cover: the Cloudinary link (cover_image_url) or an old base64 cover.
export function coverSrc(bundle) {
  if (!bundle) return null;
  const url = bundle.cover_image_url;
  if (url) return url.startsWith('/') ? `${api.defaults.baseURL || ''}${url}` : url;
  return bundle.cover_image ? `data:${bundle.cover_image_mime || 'image/jpeg'};base64,${bundle.cover_image}` : null;
}
