"use client";

import { useRef, useState } from "react";
import { useFocusTrap } from "../useFocusTrap";

interface UploadApiResponse {
  ok?: boolean;
  mode?: "created" | "updated";
  shimVersionId?: string;
  revision?: number;
  message?: string;
  error?: string;
  files?: string[];
}

export default function ShimZipUploadModal({
  onClose,
  onUploaded,
}: {
  onClose: () => void;
  onUploaded: (result: { shimVersionId: string; message: string }) => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useFocusTrap(dialogRef, onClose);

  const pickFile = (file: File | null) => {
    setError(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setSelectedFile(null);
      setError("Please select a .zip archive containing shim.json.");
      return;
    }
    setSelectedFile(file);
  };

  const handleUpload = async () => {
    if (!selectedFile || uploading) return;
    setError(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.append("file", selectedFile);
      const resp = await fetch("/api/shims/upload", {
        method: "POST",
        body: form,
      });
      const data = (await resp.json().catch(() => ({}))) as UploadApiResponse;
      if (!resp.ok || !data.ok || !data.shimVersionId) {
        setError(data.error || "Upload failed. Check that the ZIP contains a valid shim.json.");
        return;
      }
      onUploaded({
        shimVersionId: data.shimVersionId,
        message: data.message || `Uploaded ${data.shimVersionId}.`,
      });
    } catch {
      setError("Could not upload the ZIP file. Please try again.");
    } finally {
      setUploading(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0] ?? null;
    pickFile(file);
  };

  return (
    <div
      className="cs-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="cs-modal cs-modal-narrow"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shim-zip-upload-title"
      >
        <div className="cs-drawer-head">
          <div>
            <h2 id="shim-zip-upload-title" className="cs-h2">
              Upload shim ZIP
            </h2>
            <p className="cs-meta cs-mt-xxs">
              Edit your shim files locally, zip them up, and upload here to create or update a revision.
            </p>
          </div>
          <button
            type="button"
            className="cs-icon-btn"
            aria-label="Close upload dialog"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="cs-stack-md">
          <div
            className={`cs-zip-dropzone${dragging ? " cs-zip-dropzone-active" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".zip,application/zip"
              className="cs-sr-only"
              aria-label="Choose shim ZIP file"
              onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
            />
            <div className="cs-stack-xs">
              <div className="cs-settings-title">
                {selectedFile ? selectedFile.name : "Drop a .zip file here"}
              </div>
              <div className="cs-meta">
                {selectedFile
                  ? `${Math.max(1, Math.round(selectedFile.size / 1024))} KB ready to upload`
                  : "Must include shim.json (plus index.mjs or another .mjs/.js file for JS shims)."}
              </div>
              <div className="cs-mt-xs">
                <button
                  type="button"
                  className="cs-btn"
                  disabled={uploading}
                  onClick={() => inputRef.current?.click()}
                >
                  {selectedFile ? "Choose different file" : "Browse .zip file"}
                </button>
              </div>
            </div>
          </div>

          <p className="cs-meta">
            Keep the same <code>name</code> and <code>version</code> in <code>shim.json</code> to update an
            existing shim, or change them to add a new one.
          </p>

          {error && (
            <div className="cs-feedback cs-feedback-err" role="alert">
              {error}
            </div>
          )}

          <div className="cs-modal-actions">
            <button type="button" className="cs-btn cs-btn-quiet" disabled={uploading} onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="cs-btn cs-btn-primary"
              disabled={!selectedFile || uploading}
              onClick={() => void handleUpload()}
            >
              {uploading ? "Uploading…" : "Upload ZIP"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
