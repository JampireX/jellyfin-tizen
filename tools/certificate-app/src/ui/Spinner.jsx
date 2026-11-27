import React, { memo } from 'react';

function SpinnerView({ size = 16, color = 'var(--accent)', className }) {
  const radius = (size - 4) / 2;
  const center = size / 2;
  const circumference = 2 * Math.PI * radius;
  const arc = circumference * 0.75;
  return (
    <span className={className ? `spinner ${className}` : 'spinner'} style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={`${arc} ${circumference - arc}`}
        />
      </svg>
    </span>
  );
}

export const Spinner = memo(SpinnerView);
export default Spinner;
