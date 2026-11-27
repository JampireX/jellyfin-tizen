import React, { memo } from 'react';
import Icon from './Icon.jsx';

function HoverButtonView({ children, onClick, icon, iconSize = 16, title, disabled = false, variant, className, type = 'button' }) {
  const classes = ['hover-btn', variant ? `hover-btn-${variant}` : '', className || ''].filter(Boolean).join(' ');
  return (
    <button type={type} className={classes} title={title} disabled={disabled} onClick={onClick ? () => onClick() : undefined}>
      {icon ? <Icon name={icon} size={iconSize} /> : null}
      {children !== undefined && children !== null && children !== '' ? <span className="hover-btn-label">{children}</span> : null}
    </button>
  );
}

export const HoverButton = memo(HoverButtonView);
export default HoverButton;
