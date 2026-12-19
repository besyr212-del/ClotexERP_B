import React, { useEffect, useRef, useState } from 'react';

/** يحوّل الأرقام العربية/الفارسية والفواصل العربية إلى صيغة إنجليزية، ويُبقي أرقاماً ونقطة واحدة فقط. */
export function sanitizeDecimalDraft(raw: string): string {
  const mapped = raw
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٫,،]/g, '.');
  let out = '';
  let seenDot = false;
  for (const ch of mapped) {
    if (ch >= '0' && ch <= '9') out += ch;
    else if (ch === '.' && !seenDot) {
      out += ch;
      seenDot = true;
    }
  }
  return out;
}

type Props = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'type' | 'inputMode' | 'defaultValue'
> & {
  /** القيمة المثبّتة حالياً (من الحالة الأم). */
  value: string | number;
  /** يُستدعى فقط عند مغادرة الحقل أو Enter، بنص رقمي نظيف (قد يكون فارغاً). */
  onCommit: (value: string) => void;
};

/**
 * حقل رقم عشري آمن للكتابة (iOS Safari/موبايل/كمبيوتر):
 * - type=text + inputMode=decimal فلا يقطع "2." ولا يغلق لوحة المفاتيح.
 * - المسودة محلية؛ لا يُحدَّث الأب ولا يُعاد إنشاء الحقل أثناء الكتابة.
 * - التثبيت عند blur أو Enter.
 */
export const DecimalDraftInput: React.FC<Props> = ({ value, onCommit, onKeyDown, onBlur, onFocus, ...rest }) => {
  const external = value === '' || value == null ? '' : String(value);
  const [draft, setDraft] = useState(external);
  const focused = useRef(false);

  useEffect(() => {
    if (!focused.current) setDraft(external);
  }, [external]);

  const commit = () => {
    let v = draft;
    if (v.endsWith('.')) v = v.slice(0, -1);
    if (v === '.') v = '';
    if (v !== draft) setDraft(v);
    if (Number(v || 0) !== Number(external || 0) || (v === '') !== (external === '')) onCommit(v);
  };

  return (
    <input
      {...rest}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      value={draft}
      onFocus={(e) => {
        focused.current = true;
        onFocus?.(e);
      }}
      onChange={(e) => setDraft(sanitizeDecimalDraft(e.target.value))}
      onBlur={(e) => {
        focused.current = false;
        commit();
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
        onKeyDown?.(e);
      }}
    />
  );
};

export default DecimalDraftInput;
