import { whyNoRaptThing } from '@rapthooker/shared';
import { Fragment } from 'react';
import { t } from '../i18n';

/** Says why no thingName was found in page source pasted from brew.rapt.io, and what to do about it. */
export function NoThingName({ text }: { text: string }) {
  const why = whyNoRaptThing(text);
  if (why?.reason === 'none-yet') {
    const name = why.name ?? t('This device');
    return (
      <>
        {why.outdated
          ? t(
              '{name} is on firmware {firmware}, which has no thingName. Update it to 2.0 or newer (on the device: Settings, then Check for OTA update), then copy its page source again.',
              { name, firmware: why.firmware! },
            )
          : t(
              "RAPT hasn't given {name} a thingName yet. Check it's been moved over in the RAPT Brew app, then copy its page source again.",
              { name },
            )}
      </>
    );
  }
  if (why?.reason === 'device-list') {
    return (
      <>
        {t("That page lists all your devices. Open the device's own page and copy that page source instead:")}{' '}
        {why.devices.map((d, i) => (
          <Fragment key={d.url}>
            {i > 0 && ', '}
            <a href={d.url} target="_blank" rel="noreferrer">
              {d.name}
            </a>
          </Fragment>
        ))}
      </>
    );
  }
  return <>{t("No thingName found in that text. Open the device's own page on brew.rapt.io and copy its page source.")}</>;
}
