import { toast } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import { secretBlockClassName } from "@repo/ui/lib/field-styles";
import { cn } from "@repo/ui/lib/utils";
import { CheckIcon, CopyIcon, DownloadIcon } from "lucide-react";
import { useState } from "react";
import { useCopySecret } from "@/lib/clipboard";
import { downloadFile } from "@/lib/download";

const FILE_NAME = "lutrel-backup-codes.txt";

function codesText(codes: string[]) {
  return `Lutrel two-factor backup codes\nEach code works once.\n\n${codes.join("\n")}\n`;
}

/**
 * Freshly issued backup codes, shown once (the server keeps only their
 * hashes). `onSaved` once copied or downloaded.
 */
export default function BackupCodes({ codes, onSaved }: { codes: string[]; onSaved: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = useCopySecret();

  const onCopy = async () => {
    if (!(await copy(codesText(codes)))) {
      toast.error("The codes couldn't be copied. Download them instead.");
      return;
    }
    setCopied(true);
    onSaved();
  };

  return (
    <div className="flex flex-col gap-3">
      <ul
        aria-label="Backup codes"
        className={cn(secretBlockClassName, "grid grid-cols-2 gap-x-6 gap-y-1")}
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="grid grid-cols-2 gap-3">
        <Button type="button" variant="outline" onClick={() => void onCopy()}>
          {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
          {copied ? "Copied" : "Copy"}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            downloadFile(FILE_NAME, codesText(codes), "text/plain");
            onSaved();
          }}
        >
          <DownloadIcon />
          Download
        </Button>
      </div>
    </div>
  );
}
