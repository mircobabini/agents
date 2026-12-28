"use client";

import { createContext, useContext } from "react";
import { defaultBranding, type Branding } from "@/config/branding";

const BrandingContext = createContext<Branding>(defaultBranding);

export function BrandingProvider({
  branding,
  children,
}: {
  branding: Branding;
  children: React.ReactNode;
}) {
  return (
    <BrandingContext.Provider value={branding}>
      {children}
    </BrandingContext.Provider>
  );
}

export function useBranding(): Branding {
  return useContext(BrandingContext);
}
