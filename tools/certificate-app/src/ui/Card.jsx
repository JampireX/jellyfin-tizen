import React, { memo } from 'react';

function CardView({ title, count, action, children, className }) {
  return (
    <section className={className ? `card ${className}` : 'card'}>
      <div className="card-head">
        <h2 className="card-title">{String(title == null ? '' : title).toUpperCase()}</h2>
        {count !== null && count !== undefined ? <div className="card-count">{String(count)}</div> : null}
        {action || null}
      </div>
      <div className="card-sep" />
      <div className="card-body">{children}</div>
    </section>
  );
}

export const Card = memo(CardView);
export default Card;
