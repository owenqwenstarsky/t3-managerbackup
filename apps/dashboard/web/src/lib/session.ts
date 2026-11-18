import { createContext, useContext } from "react";
import type { PublicUser } from "../../../server/shared/types";

/** The signed-in user. Provided by App once signed in. */
export const MeContext = createContext<PublicUser | null>(null);

export function useMe(): PublicUser {
  const me = useContext(MeContext);
  if (!me) throw new Error("useMe outside a signed-in page");
  return me;
}

export function useIsAdmin(): boolean {
  return useContext(MeContext)?.role === "admin";
}
