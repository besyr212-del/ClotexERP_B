/** النوافذ الجانبية: تُفتح فوق أي شاشة دون مغادرتها، وتحفظ محتواها عند التصغير. */
export type SideWindow =
  | { kind: 'inquiry'; query: string; nonce: number }
  | { kind: 'statement'; side: 'customer' | 'supplier'; partyId: string; name: string };
export type SideWindowKind = SideWindow['kind'];
export interface SideWindowsState { windows: SideWindow[]; shown: SideWindowKind | null; wide: boolean }

let state: SideWindowsState = { windows: [], shown: null, wide: false };
const listeners = new Set<() => void>();
const set = (next: Partial<SideWindowsState>) => { state = { ...state, ...next }; listeners.forEach((l) => l()); };
const put = (win: SideWindow) => set({ windows: [...state.windows.filter((w) => w.kind !== win.kind), win], shown: win.kind });
const find = <K extends SideWindowKind>(kind: K) => state.windows.find((w): w is Extract<SideWindow, { kind: K }> => w.kind === kind);

export const sideWindows = {
  subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
  get: () => state,
  /** بلا نص: يعيد الاستعلام المفتوح كما تُرك. */
  openInquiry: (query = '') => {
    const open = find('inquiry');
    if (open && !query) { set({ shown: 'inquiry' }); return; }
    put({ kind: 'inquiry', query, nonce: (open?.nonce ?? 0) + 1 });
  },
  openStatement: (side: 'customer' | 'supplier', partyId: string, name: string) => put({ kind: 'statement', side, partyId, name }),
  show: (kind: SideWindowKind) => { if (find(kind)) set({ shown: kind }); },
  minimize: () => set({ shown: null }),
  toggleWide: () => set({ wide: !state.wide }),
  /** دخول مستخدم أو فرع آخر: لا تبقى بيانات السابق ظاهرة. */
  closeAll: () => { if (state.windows.length) set({ windows: [], shown: null }); },
  close: (kind: SideWindowKind) => set({ windows: state.windows.filter((w) => w.kind !== kind), shown: state.shown === kind ? null : state.shown }),
};
