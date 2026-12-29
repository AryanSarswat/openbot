import { LIVE_CREDIT_CAP_MAX } from "@openbot/contracts/live-apps";
import { Button, CopyButton, Dialog, IconButton, QrCode, ScanLine, SliderField, toast, X } from "@openbot/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { useText } from "../../text";

export type SiteState = "live" | "edits" | "paused" | "blocked";

const LIMIT_STOPS = [0, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, LIVE_CREDIT_CAP_MAX];
const NEAR_LIMIT = 0.8;
const QR_SIZE = 168;

export const isLimitReached = (cap: number, used: number) => cap > 0 && used >= cap;

export const nextSiteLimit = (cap: number, used: number) =>
  LIMIT_STOPS.find((stop) => stop > cap && stop > used) ?? null;

function limitStops(...caps: number[]): number[] {
  return [...new Set([...LIMIT_STOPS, ...caps])].sort((left, right) => left - right);
}

function splitHost(url: string): { name: string; domain: string } {
  const { host } = new URL(url);
  const dot = host.indexOf(".");
  return dot < 0 ? { name: host, domain: "" } : { name: host.slice(0, dot), domain: host.slice(dot) };
}

export function SiteDot(props: { state: SiteState }) {
  return <span class="site-dot" data-state={props.state} aria-hidden="true" />;
}

export function SiteModal(props: { open: boolean; label: string; onClose: () => void; children: JSX.Element }) {
  return (
    <Dialog.Root open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay class="ui-confirm-dialog-overlay">
          <Dialog.Content
            as="section"
            class="site-modal"
            aria-label={props.label}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
            }}
          >
            {props.children}
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function SiteModalHeader(props: {
  title: string;
  state?: SiteState | undefined;
  note?: string | undefined;
  onClose: () => void;
}) {
  const { t } = useText();
  return (
    <header class="site-modal-header">
      <div class="site-modal-heading">
        <Dialog.Title as="h2">{props.title}</Dialog.Title>
        <Show when={props.note}>
          <p role="status">
            <Show when={props.state}>{(state) => <SiteDot state={state()} />}</Show>
            <span>{props.note}</span>
          </p>
        </Show>
      </div>
      <IconButton type="button" variant="ghost" label={t("common.close")} onClick={() => props.onClose()}>
        <X aria-hidden="true" />
      </IconButton>
    </header>
  );
}

export function SiteAddress(props: { url: string; disabled?: boolean | undefined; onOpen?: (() => void) | undefined }) {
  const { t } = useText();
  const host = createMemo(() => splitHost(props.url));
  return (
    <Button
      as="a"
      variant="link"
      class="site-address"
      href={props.disabled ? undefined : props.url}
      aria-disabled={props.disabled ? "true" : undefined}
      target="_blank"
      rel="noreferrer"
      aria-label={t("settings.hostedSites.openLabel", { hostname: `${host().name}${host().domain}` })}
      onClick={(event: MouseEvent) => {
        if (!props.onOpen) return;
        event.preventDefault();
        if (!props.disabled) props.onOpen();
      }}
    >
      <span class="site-address-name">{host().name}</span>
      <span class="site-address-domain">{host().domain}</span>
    </Button>
  );
}

export function SiteLinkField(props: { url: string; copy: boolean; onOpen?: (() => void) | undefined }) {
  const { t } = useText();
  const [codeOpen, setCodeOpen] = createSignal(false);
  return (
    <div>
      <div class="site-link">
        <SiteAddress url={props.url} onOpen={props.onOpen} />
        <IconButton
          type="button"
          variant="ghost"
          label={t("app.gameStudio.shareCodeToggle")}
          aria-expanded={codeOpen() ? "true" : "false"}
          onClick={() => setCodeOpen((open) => !open)}
        >
          <ScanLine aria-hidden="true" />
        </IconButton>
        <Show when={props.copy}>
          <CopyButton
            iconOnly
            variant="ghost"
            size="icon-sm"
            value={props.url}
            label={t("billing.referral.link.copy")}
            aria-label={t("billing.referral.link.copy")}
            onCopyError={() => toast.error(t("billing.referral.link.copyFailed"))}
          />
        </Show>
      </div>
      <SiteFold open={codeOpen()}>
        <div class="site-code">
          <QrCode value={props.url} label={t("app.gameStudio.shareCode")} size={QR_SIZE} />
        </div>
      </SiteFold>
    </div>
  );
}

export function SiteCopyAction(props: { url: string }) {
  const { t } = useText();
  return (
    <CopyButton
      variant="default"
      size="default"
      fullWidth
      value={props.url}
      label={t("billing.referral.link.copy")}
      onCopyError={() => toast.error(t("billing.referral.link.copyFailed"))}
    />
  );
}

export function SiteFold(props: { open: boolean; children: JSX.Element }) {
  return (
    <div class="site-fold" data-open={props.open ? "" : undefined} inert={!props.open}>
      <div>{props.children}</div>
    </div>
  );
}

export function useSiteUsage() {
  const { t, format } = useText();
  return (cap: number, used: number) => {
    if (cap <= 0) return t("app.gameStudio.shareLimitFree");
    const credits = format.number(cap);
    return used > 0
      ? t("app.gameStudio.shareLimitUsed", { used: format.number(used), credits })
      : t("app.gameStudio.shareLimitCredits", { credits });
  };
}

export function SiteLimitField(props: {
  cap: number;
  used: number;
  disabled?: boolean | undefined;
  onSave: (cap: number) => Promise<boolean>;
}) {
  const { t } = useText();
  const usage = useSiteUsage();
  const [draft, setDraft] = createSignal<number | null>(null);
  const cap = () => draft() ?? props.cap;
  const stops = createMemo(() => limitStops(props.cap, cap()));
  const usedShare = () => (cap() > 0 ? Math.min(1, props.used / cap()) : 0);
  const stopAt = (index: number) => stops()[index] ?? 0;
  let wanted: number | null = null;
  let sending: number | null = null;
  let closed = false;
  onCleanup(() => {
    closed = true;
  });

  async function save(next: number) {
    if (sending !== null) {
      wanted = next === sending ? null : next;
      return;
    }
    if (next === props.cap) {
      setDraft(null);
      return;
    }
    wanted = next;
    while (wanted !== null) {
      sending = wanted;
      wanted = null;
      const saved = await props.onSave(sending);
      if (closed) return;
      if (!saved) wanted = null;
    }
    sending = null;
    setDraft(null);
  }

  return (
    <SliderField
      class="site-limit"
      label={t("app.gameStudio.shareLimitLabel")}
      value={stops().indexOf(cap())}
      minValue={0}
      maxValue={stops().length - 1}
      progress={usedShare()}
      level={usedShare() >= NEAR_LIMIT ? "warning" : undefined}
      disabled={props.disabled ?? false}
      formatValue={(index) => usage(stopAt(index), props.used)}
      onChange={(index) => setDraft(stopAt(index))}
      onChangeEnd={(index) => void save(stopAt(index))}
    />
  );
}
