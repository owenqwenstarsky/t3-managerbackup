import { useBoardsKit } from "./context";
export function useFormat() { const kit = useBoardsKit(); return { ago: kit.relativeTime, dateTime: kit.dateTime }; }
