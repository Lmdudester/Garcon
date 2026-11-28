import { Fragment, useEffect, useRef, useState, type ClipboardEvent, type RefObject } from 'react';
import type { ServerLogsResponse, ServerResponse } from '@garcon/shared';
import { FileText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { api, ApiError } from '@/lib/api';

interface ServerLogsDialogProps {
  server: ServerResponse;
  fallbackFocusRef: RefObject<HTMLDivElement>;
}

type Snapshot =
  | { status: 'loading' }
  | { status: 'loaded'; data: ServerLogsResponse }
  | { status: 'error'; message: string };

function getSnapshotMessage(snapshot: Snapshot): string {
  switch (snapshot.status) {
    case 'loading':
      return 'Loading Docker logs…';
    case 'error':
      return snapshot.message;
    case 'loaded':
      return snapshot.data.logs
        ? `Snapshot of up to ${snapshot.data.lineLimit.toLocaleString()} recent lines from stdout and stderr.`
        : 'No Docker logs yet.';
  }
}

function preserveLogCopy(event: ClipboardEvent<HTMLDivElement>) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;

  const range = selection.getRangeAt(0);
  if (!event.currentTarget.querySelector('pre')?.contains(range.commonAncestorContainer)) return;

  // Native selection can drop the terminating newline when there is no final blank row.
  const text = range.toString();
  if (selection.toString().replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')) return;

  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
}

export function ServerLogsDialog({ server, fallbackFocusRef }: ServerLogsDialogProps) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot>({ status: 'loading' });
  const requestRef = useRef<AbortController | null>(null);
  const outputRef = useRef<HTMLDivElement>(null);
  const isRunning = server.status === 'running';

  useEffect(() => () => requestRef.current?.abort(), []);

  useEffect(() => {
    const output = outputRef.current;
    if (output) output.scrollTop = output.scrollHeight;
  }, [snapshot]);

  async function handleOpenChange(nextOpen: boolean) {
    requestRef.current?.abort();
    setOpen(nextOpen);
    if (!nextOpen) return;

    const request = new AbortController();
    requestRef.current = request;
    setSnapshot({ status: 'loading' });
    try {
      const data = await api.servers.logs(server.id, request.signal);
      if (!request.signal.aborted) setSnapshot({ status: 'loaded', data });
    } catch (error) {
      if (request.signal.aborted) return;
      const message = error instanceof ApiError
        ? error.message
        : 'Could not load Docker logs. Close and reopen Logs to try again.';
      setSnapshot({ status: 'error', message });
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {isRunning && (
        <DialogTrigger asChild>
          <Button size="sm" variant="outline">
            <FileText className="h-4 w-4 mr-1" aria-hidden="true" />
            Logs
          </Button>
        </DialogTrigger>
      )}
      <DialogContent
        className="w-[calc(100%_-_2rem)] max-w-4xl max-h-[85dvh] overflow-y-auto"
        onCloseAutoFocus={(event) => {
          if (!isRunning) {
            event.preventDefault();
            fallbackFocusRef.current?.focus();
          }
        }}
      >
        <DialogHeader className="min-w-0 pr-6">
          <DialogTitle className="break-words">Docker logs for {server.name}</DialogTitle>
          <DialogDescription role={snapshot.status === 'error' ? 'alert' : 'status'}>
            {getSnapshotMessage(snapshot)}
          </DialogDescription>
        </DialogHeader>
        {snapshot.status === 'loaded' && snapshot.data.logs && (
          <div
            ref={outputRef}
            role="region"
            aria-label="Docker log output"
            tabIndex={0}
            onCopy={preserveLogCopy}
            className="min-w-0 max-h-[60dvh] overflow-auto rounded-md border bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <pre className="w-max min-w-full text-sm/6">
              {snapshot.data.logs.split('\n').map((line, index, lines) => {
                const isLastLine = index === lines.length - 1;
                if (isLastLine && line === '') return null;

                return (
                  <Fragment key={index}>
                    <span className="inline-block min-h-6 min-w-full px-3 align-top even:bg-slate-300 dark:even:bg-slate-600">
                      {line}
                    </span>
                    {!isLastLine && '\n'}
                  </Fragment>
                );
              })}
            </pre>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
