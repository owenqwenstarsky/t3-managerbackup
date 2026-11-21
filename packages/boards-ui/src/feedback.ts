import { useBoardsKit } from "./context";
export const useToast = () => useBoardsKit().toast;
export const useConfirm = () => useBoardsKit().confirm;
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : typeof error === "string" ? error : "Something went wrong."; }
