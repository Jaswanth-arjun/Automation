import React, { useEffect, useState } from 'react';

/**
 * User avatar that never leaves a broken-image icon behind.
 *
 * Google/CDN photo URLs can expire, be blocked by referrer rules, or simply
 * fail to load. When that happens we fall back to the user's initials, which is
 * the same thing we show when there is no photo at all.
 */
export default function UserAvatar({ src, name = '', initials = '' }) {
  const [failed, setFailed] = useState(false);

  // A new photo URL gets a fresh chance to load.
  useEffect(() => {
    setFailed(false);
  }, [src]);

  const text =
    initials ||
    String(name || 'U')
      .split(/[\s@.]+/)
      .filter(Boolean)
      .map((word) => word[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() ||
    'U';

  if (!src || failed) return <span>{text}</span>;

  return (
    <img
      src={src}
      alt={name}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}
