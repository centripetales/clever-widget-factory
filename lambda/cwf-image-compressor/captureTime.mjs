// EXIF DateTimeOriginal is the camera's wall clock with no timezone; exifr
// returns it as a Date in the runtime's own timezone, so its local getters give
// back the camera's digits. OffsetTimeOriginal says which zone they are in.
// Without it, assume Manila (+08:00, no DST), where the photos are taken.
export function exifCaptureInstant(wallClock, offset) {
  const d = new Date(wallClock);
  if (isNaN(d.getTime())) return null;
  const zone = /^[+-]\d{2}:\d{2}$/.test(offset) ? offset : '+08:00';
  const pad = (n) => String(n).padStart(2, '0');
  const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const instant = new Date(`${local}${zone}`);
  return isNaN(instant.getTime()) ? null : instant.toISOString();
}
