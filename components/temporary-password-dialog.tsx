"use client";

import { useEffect, useRef, useState } from "react";

export type TemporaryPasswordNotice = {
  name: string;
  email: string;
  password: string;
  reason: "created" | "reset";
};

export function TemporaryPasswordDialog({ notice, onAcknowledge }: {
  notice: TemporaryPasswordNotice;
  onAcknowledge: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  async function copyPassword() {
    try {
      await navigator.clipboard.writeText(notice.password);
      setCopyStatus("Password copied.");
    } catch {
      setCopyStatus("Select the password above and copy it manually.");
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="temporaryPasswordDialog"
      aria-labelledby="temporaryPasswordTitle"
      aria-describedby="temporaryPasswordInstructions"
      onCancel={(event) => event.preventDefault()}
    >
      <h2 id="temporaryPasswordTitle">{notice.reason === "created" ? "New account created" : "Password reset"}</h2>
      <p className="temporaryPasswordRecipient"><strong>{notice.name}</strong><br />{notice.email}</p>
      <p id="temporaryPasswordInstructions"><strong>Important: copy this temporary password and send it to the user.</strong> It will no longer be shown after you click OK.</p>
      <label>
        <span>Temporary password</span>
        <input readOnly value={notice.password} autoFocus onFocus={(event) => event.currentTarget.select()} />
      </label>
      <p role="status">{copyStatus}</p>
      <div className="temporaryPasswordActions">
        <button type="button" className="ghostButton" onClick={copyPassword}>Copy password</button>
        <button type="button" className="primaryButton" onClick={onAcknowledge}>OK</button>
      </div>
    </dialog>
  );
}
