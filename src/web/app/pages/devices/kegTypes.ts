import { useCallback, useEffect, useState } from 'react';
import type { KegKind, KegType, KegTypeInput } from '@rapthooker/shared';
import { api } from '../../api';
import { num } from '../../format';
import { t } from '../../i18n';
import type { useUnits } from '../../units';

type Units = ReturnType<typeof useUnits>;

/** The types of keg and cylinder to pick from (null until they've loaded), when they're needed. */
export function useKegTypes(needed: boolean): {
  types: KegType[] | null;
  error: unknown;
  add: (input: KegTypeInput) => Promise<KegType>;
  reload: () => Promise<void>;
} {
  const [types, setTypes] = useState<KegType[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(async () => {
    try {
      setTypes(await api.kegTypes());
      setError(null);
    } catch (err) {
      setTypes((cur) => cur ?? []);
      setError(err);
    }
  }, []);
  useEffect(() => {
    if (needed) void reload();
  }, [needed, reload]);
  const add = useCallback(async (input: KegTypeInput) => {
    const type = await api.addKegType(input);
    setTypes((cur) => [type, ...(cur ?? [])]);
    return type;
  }, []);
  return { types, error, add, reload };
}

/** What a keg (or cylinder) holds and weighs empty, in short: "19 L, 4.8 kg empty". */
export function kegSizeText(u: Units, kind: KegKind, holds: number | null, emptyG: number | null): string {
  const size = holds === null || holds <= 0 ? null : kind === 'keg' ? t('{n} L', { n: num(holds, 1, 0) }) : u.weightText(holds, 1);
  const empty = emptyG === null ? null : t('{weight} empty', { weight: u.weightText(emptyG, u.weight === 'lb' ? 1 : 2) });
  return [size, empty].filter(Boolean).join(', ');
}

export const kegTypeText = (u: Units, type: KegType): string =>
  kegSizeText(u, type.kind, type.kind === 'keg' ? type.capacityL : type.capacityG, type.emptyG);
