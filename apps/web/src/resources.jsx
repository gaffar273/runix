import React, { useLayoutEffect, useId, useRef } from "react";
import { X } from "lucide-react";
import "./resources.css";

export function PageHeader({ title, description, children }) {
  return <header className="projectTitle workspaceTitle pageHeader">
    <div><h1>{title}</h1><p>{description}</p></div>
    {children}
  </header>;
}

export function ResourceDialog({ title, busy, onClose, children }) {
  const ref = useRef(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    dialog.querySelector("input:not([type=hidden])")?.focus();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="resourceDialog" aria-labelledby={id}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="sectionTitle"><h2 id={id}>{title}</h2>
      <button className="bare" aria-label="Close" disabled={busy} onClick={onClose}><X /></button>
    </header>
    {children}
  </dialog>;
}
