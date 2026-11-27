import React, { memo } from 'react';

const modules = import.meta.glob('../assets/svg/*.svg', { query: '?raw', import: 'default', eager: true });

const SVG_ICONS = {};
Object.keys(modules).forEach((path) => {
  const file = path.slice(path.lastIndexOf('/') + 1);
  SVG_ICONS[file.replace(/\.svg$/, '')] = modules[path];
});

function IconView({ name, size = 16, color, className, style, title }) {
  const svg = SVG_ICONS[name];
  if (!svg) return null;
  const merged = { width: size, height: size, ...(color ? { color } : null), ...style };
  return (
    <span
      className={className ? `icon ${className}` : 'icon'}
      style={merged}
      title={title}
      aria-hidden={title ? undefined : true}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export const Icon = memo(IconView);
export default Icon;
