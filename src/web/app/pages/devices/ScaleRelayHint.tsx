import { Fragment } from 'react';
import { useLive } from '../../live';
import { href } from '../../router';
import { t } from '../../i18n';
import { Trans } from '../../i18n/Trans';
import './devices.css';

/** For a device the hub doesn't hear: the scales that could pass it on, but haven't been switched on to. */
export function ScaleRelayHint() {
  const { scales } = useLive();
  const off = scales.flatMap((s) => {
    const pillId = s.platforms.find((p) => p.pillId)?.pillId;
    return pillId && s.relay?.enabled === false ? [{ id: s.id, name: s.name, pillId }] : [];
  });
  if (!off.length) return null;
  const links = off.map((s, i) => (
    <Fragment key={s.id}>
      {i > 0 && ', '}
      <a href={href.pill(s.pillId)}>{s.name}</a>
    </Fragment>
  ));
  return (
    <p className="hint scale-relay-hint">
      <Trans
        // i18n: {scales} is a list of links, each a scale's name
        text={t(
          'If a device is out of the hub’s reach, a RogueBrew Scale near it can pass on what it sends. Switch that on under Scale on the scale’s page: {scales}.',
        )}
        values={{ scales: links }}
      />
    </p>
  );
}
