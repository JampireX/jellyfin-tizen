import React, { memo } from 'react';

// A switch with a label; keyboard: Space/Enter
function ToggleView({ value = false, onChange, label, hint, disabled = false }) {
  const on = Boolean(value);
  const flip = () => {
    if (!disabled && onChange) onChange(!on);
  };
  return (
    <div className="toggle-row" data-disabled={disabled ? 'true' : 'false'}>
      <div
        className="toggle"
        data-on={on ? 'true' : 'false'}
        role="switch"
        aria-checked={on}
        aria-disabled={disabled}
        aria-label={label}
        tabIndex={disabled ? -1 : 0}
        onMouseDown={(event) => {
          event.preventDefault();
          flip();
        }}
        onKeyDown={(event) => {
          if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            flip();
          }
        }}
      >
        <div className="toggle-knob" />
      </div>
      <div className="toggle-text" onMouseDown={(event) => {
        event.preventDefault();
        flip();
      }}>
        <div className="toggle-label">{label}</div>
        {hint ? <div className="hint">{hint}</div> : null}
      </div>
    </div>
  );
}

export const Toggle = memo(ToggleView);
export default Toggle;
