import { useEffect, useState } from 'react';
import { onBusyChange } from '../lib/api';

/**
 * A thin moving bar under the header while any API request is in flight (shown after 250 ms, so quick answers
 * do not flicker). After 6 s a note explains the wait: the free database sleeps when unused and a state may be
 * loading, so the first answer can take a while.
 */
export default function TopProgress() {
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    let show: number | undefined, note: number | undefined;
    const off = onBusyChange(n => {
      if (n > 0 && show === undefined) {
        show = window.setTimeout(() => setBusy(true), 250);
        note = window.setTimeout(() => setSlow(true), 6000);
      } else if (n === 0) {
        window.clearTimeout(show); window.clearTimeout(note);
        show = note = undefined;
        setBusy(false); setSlow(false);
      }
    });
    return () => { off(); window.clearTimeout(show); window.clearTimeout(note); };
  }, []);

  if (!busy) return null;
  return (
    <>
      <div className="top-progress" role="progressbar" aria-label="Loading" aria-busy="true"><i /></div>
      {slow && (
        <div className="slow-note" role="status">
          <span className="spin" aria-hidden="true" /> Still working… the database may be waking up or loading data.
        </div>
      )}
    </>
  );
}
