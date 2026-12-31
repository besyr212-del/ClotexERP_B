import React, { useCallback, useState } from 'react';
import { listCustomers } from '../../lib/api/customersApi';
import { listSuppliers } from '../../lib/api/suppliersApi';
import { SmartPartySearch } from '../SmartPartySearch';

interface Option { id: string; name: string; code?: string | null; phone?: string | null }

/** اختيار عميل أو مورد ببحث من الخادم، فلا تُقتطع القائمة في الشركات الكبيرة. */
export const PartyPicker = ({ kind, value, onChange, placeholder }: { kind: 'CUSTOMER' | 'SUPPLIER'; value: string; onChange: (id: string, name: string) => void; placeholder: string }) => {
  const [known, setKnown] = useState<Option[]>([]);
  const fetchOptions = useCallback(async (q: string) => {
    const params = { search: q || undefined, pageSize: 30 };
    const rows = (kind === 'CUSTOMER' ? (await listCustomers(params)).data : (await listSuppliers(params)).data) as unknown as Option[];
    setKnown((prev) => [...new Map([...prev, ...rows].map((x) => [x.id, x])).values()]);
    return rows;
  }, [kind]);
  return (
    <SmartPartySearch<Option> options={known} selectedId={value} hideStatus placeholder={placeholder} fetchOptions={fetchOptions}
      className="[&_input]:h-[46px] [&_input]:rounded-[9px] [&_input]:border-[#E5E3EB] [&_input]:text-base [&_input]:shadow-none"
      onSelect={(id) => onChange(id, known.find((x) => x.id === id)?.name ?? '')} />
  );
};
