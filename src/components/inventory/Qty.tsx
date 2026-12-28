import { fmtQty, useUnitLabels } from './RollEntry';

/** كمية توب واحد بوحدته. */
export const Qty = ({ value, unit }: { value: number | null | undefined; unit?: string }) => {
  const units = useUnitLabels();
  return <span className="whitespace-nowrap"><bdi dir="ltr">{fmtQty(Number(value) || 0)}</bdi> {units[unit === 'kg' ? 1 : 0]}</span>;
};

/** أمتار وكيلو منفصلان دائماً. */
export const MixedQty = ({ meters, kg }: { meters: number; kg?: number | null }) => (
  <span>
    {(meters > 0 || !kg) && <Qty value={meters} />}
    {meters > 0 && Number(kg) > 0 && ' + '}
    {Number(kg) > 0 && <Qty value={kg} unit="kg" />}
  </span>
);
