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
