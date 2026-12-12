"use client"

import { useEffect } from "react"
import { Toaster as Sonner, toast, type ToasterProps } from "sonner"
import { installTapToDismiss } from "@/lib/toastTap"
import { CircleCheckIcon, InfoIcon, WarningIcon as TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "@/components/icons"

const Toaster = ({ ...props }: ToasterProps) => {
  // A tap on a toast dismisses it on a touch screen (lib/toastTap): sonner
  // alone kept a touched toast on screen for good.
  useEffect(() => installTapToDismiss(document, () => toast.dismiss()), [])
  return (
    <Sonner
      theme="system"
      className="toaster group"
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      // Off the bottom edge by the safe-area inset as well as sonner's own
      // gap (16px on a phone, 24px wider), so a toast never lands under
      // Android's system navigation buttons.
      offset={{ bottom: "calc(var(--safe-bottom) + 24px)" }}
      mobileOffset={{ bottom: "calc(var(--safe-bottom) + 16px)" }}
      toastOptions={{
        classNames: {
          toast: "cn-toast",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
