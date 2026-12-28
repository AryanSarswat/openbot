import { type BillingCurrency, type BillingInterval, isOpenBillingStatus } from "@openbot/contracts/billing";
import {
  LICENSE_INCLUDED_USERS,
  LICENSE_MAX_USERS,
  LICENSE_TRIAL_DATE_FORMAT,
  LICENSE_YEAR_DISCOUNT_PERCENT,
  type License,
  type LicenseCheckoutRequest,
  type LicensePlan,
  type LicenseState,
  type LicenseTier,
  type LicenseUser,
  licenseIncludedUsers,
  licenseListMonthly,
  licenseOrderFor,
  licenseOrderMonthly,
  licensePeriodAmount,
  licensePlanOf,
  licensePlanPrice,
  type PricingOrder,
} from "@openbot/contracts/license";
import { normalizeEmailAddress } from "@openbot/contracts/validation";
import type { AppTextKey } from "@openbot/i18n";
import {
  Alert,
  AlertActions,
  AlertContent,
  AlertDescription,
  AlertIcon,
  Badge,
  BriefcaseBusiness,
  Button,
  buttonVariants,
  Check,
  ConfirmDialog,
  CreditCard,
  Dialog,
  DropdownMenu,
  Ellipsis,
  Field,
  IconButton,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
  LicensedStar,
  OctagonX,
  RotateCcw,
  SettingsSection,
  ShieldCheck,
  SliderField,
  SlidersHorizontal,
  Spinner,
  Text,
  TriangleAlert,
  UserAvatar,
  UsersRound,
  X,
  Zap,
} from "@openbot/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import { LoadErrorAlert } from "../../components/LoadErrorAlert";
import { useText } from "../../text";
import { toast } from "../../toast";
import { HostedBillingSwitch } from "../servers/HostedServerPricing";
import { type BillingDetailsCalls, BillingDetailsFields, createBillingDetailsForm } from "./BillingDetailsFields";
import { licenseCreditsText, paymentFailed, STATUS_BADGE } from "./billing-labels";
import { CancelFeedbackDialog } from "./CancelFeedbackDialog";
import { licenseCurrency } from "./license-currency";
import type { LicenseStore } from "./license-store";
import { formatMinorMoney } from "./money";

const EMAIL_PLACEHOLDER = "person@company.com";

export interface LicenseSectionProps {
  store: LicenseStore;
  onManagePayment?: (() => void) | undefined;
  onContactUs?: (() => void) | undefined;
  startBuying?: boolean | undefined;
  startOrder?: PricingOrder | undefined;
  billingDetails?: BillingDetailsCalls | undefined;
}

export function licenseMinimumUsers(state: LicenseState): number {
  return Math.min(LICENSE_MAX_USERS, Math.max(LICENSE_INCLUDED_USERS, state.used));
}

function isOneUser(license: License): boolean {
  return licensePlanOf(license).tier !== "team";
}

const TIER_TITLE = {
  starter: "billing.license.tier.starter.title",
  team: "billing.license.tier.team.title",
} as const satisfies Record<LicenseTier, AppTextKey>;

export function LicenseSection(props: LicenseSectionProps): JSX.Element {
  const { t } = useText();
  const [changing, setChanging] = createSignal(false);
  const [planning, setPlanning] = createSignal(false);
  const [listing, setListing] = createSignal(false);
  const [removing, setRemoving] = createSignal<LicenseUser | null>(null);
  const [peopleNotice, setPeopleNotice] = createSignal<string | null>(null);
  const [cancelling, setCancelling] = createSignal(false);
  const state = () => props.store.state.license;
  const open = () => {
    const license = state()?.license;
    return license && isOpenBillingStatus(license.status) ? license : null;
  };

  return (
    <Show
      when={state()?.available ? state() : null}
      fallback={
        <Show when={state() ? null : props.store.state.error}>
          {(message) => <LicenseLoadError message={message()} store={props.store} />}
        </Show>
      }
    >
      {(current) => (
        <>
          <SettingsSection title={t("billing.license.title")} description={t("billing.license.description")}>
            <div class="billing-license">
              <Show when={(cancelling() || listing()) && open() ? null : props.store.state.actionError}>
                {(message) => (
                  <Alert tone="danger" role="alert">
                    <AlertIcon>
                      <TriangleAlert aria-hidden="true" />
                    </AlertIcon>
                    <AlertContent>
                      <AlertDescription>{message()}</AlertDescription>
                    </AlertContent>
                  </Alert>
                )}
              </Show>
              <Show when={open()}>
                {(license) => (
                  <LicenseAlerts
                    license={license()}
                    used={current().users.length}
                    store={props.store}
                    onChangeUsers={() => (isOneUser(license()) ? setPlanning(true) : setChanging(true))}
                    onManagePayment={props.onManagePayment}
                  />
                )}
              </Show>
              <Show
                when={open()}
                fallback={
                  <LicenseOffer
                    state={current()}
                    store={props.store}
                    startBuying={props.startBuying ?? false}
                    startOrder={props.startOrder}
                    billingDetails={props.billingDetails}
                    onContactUs={props.onContactUs}
                  />
                }
              >
                {(license) => (
                  <ActiveLicenseRow
                    license={license()}
                    used={current().users.length}
                    pending={props.store.state.pending}
                    onShowUsers={() => {
                      setPeopleNotice(null);
                      setListing(true);
                    }}
                    onChangeUsers={() => setChanging(true)}
                    onChangePlan={() => setPlanning(true)}
                    onManagePayment={props.onManagePayment}
                    onCancel={() => {
                      props.store.clearActionError();
                      setCancelling(true);
                    }}
                    onRenew={() => void props.store.setRenewal(false)}
                  />
                )}
              </Show>
            </div>
          </SettingsSection>
          <hr class="billing-license-divider" />
          <Show when={changing() ? open() : null}>
            {(license) => (
              <ChangeUsersDialog
                license={license()}
                minimum={licenseMinimumUsers(current())}
                used={current().used}
                store={props.store}
                onContactUs={props.onContactUs}
                onClose={() => setChanging(false)}
              />
            )}
          </Show>
          <Show when={planning() ? open() : null}>
            {(license) => (
              <ChangePlanDialog
                license={license()}
                minimum={licenseMinimumUsers(current())}
                store={props.store}
                onClose={() => setPlanning(false)}
              />
            )}
          </Show>
          <Show when={listing() && !removing() ? open() : null}>
            {(license) => (
              <LicensePeopleDialog
                notice={peopleNotice()}
                onNotice={setPeopleNotice}
                users={current().users}
                license={license()}
                store={props.store}
                onAddSeats={() => {
                  setListing(false);
                  if (isOneUser(license())) setPlanning(true);
                  else setChanging(true);
                }}
                onRemove={(user) => {
                  props.store.clearActionError();
                  setRemoving(user);
                }}
                onClose={() => setListing(false)}
              />
            )}
          </Show>
          <Show when={open() ? removing() : null}>
            {(user) => (
              <RemoveLicenseDialog
                user={user()}
                store={props.store}
                onRemoved={(email) => setPeopleNotice(t("billing.license.remove.done", { email }))}
                onClose={() => setRemoving(null)}
              />
            )}
          </Show>
          <Show when={cancelling() ? open() : null}>
            {(license) => (
              <CancelFeedbackDialog
                title={t("billing.license.cancel.title")}
                description={<CancelDescription license={license()} />}
                confirmLabel={t("billing.license.action.cancel")}
                keepLabel={t("billing.license.cancel.keep")}
                pending={props.store.state.pending === "renewal"}
                error={props.store.state.actionError}
                onKeep={() => {
                  setCancelling(false);
                  props.store.clearActionError();
                  props.store.track("cancel_kept");
                }}
                onConfirm={async (feedback) => {
                  if (!(await props.store.setRenewal(true, feedback))) return;
                  setCancelling(false);
                  toast.success(t(feedback ? "billing.cancelReason.thanks" : "billing.cancelReason.cancelled"));
                }}
              />
            )}
          </Show>
        </>
      )}
    </Show>
  );
}

function LicenseLoadError(props: { message: string; store: LicenseStore }): JSX.Element {
  const { t } = useText();
  return (
    <>
      <SettingsSection title={t("billing.license.title")} description={t("billing.license.description")}>
        <div class="billing-license">
          <LoadErrorAlert message={props.message} onRetry={() => void props.store.load()} />
        </div>
      </SettingsSection>
      <hr class="billing-license-divider" />
    </>
  );
}

function CancelDescription(props: { license: License }): JSX.Element {
  const { t, format } = useText();
  return (
    <Show when={props.license.currentPeriodEnd} fallback={t("billing.license.cancel.descriptionNow")}>
      {(end) => t("billing.license.cancel.description", { date: format.date(end(), { dateStyle: "long" }) })}
    </Show>
  );
}

function LicenseAlerts(props: {
  license: License;
  used: number;
  store: LicenseStore;
  onChangeUsers: () => void;
  onManagePayment: (() => void) | undefined;
}): JSX.Element {
  const { t } = useText();
  createEffect(
    () => props.used > props.license.users,
    (overLimit) => {
      if (overLimit) props.store.track("over_limit_shown");
    },
  );
  return (
    <>
      <Show when={paymentFailed(props.license)}>
        <Alert tone="warning">
          <AlertIcon>
            <TriangleAlert aria-hidden="true" />
          </AlertIcon>
          <AlertContent>
            <AlertDescription>{t("billing.license.paymentFailed")}</AlertDescription>
          </AlertContent>
          <Show when={props.onManagePayment}>
            {(manage) => (
              <AlertActions>
                <Button type="button" size="sm" onClick={() => manage()()}>
                  {t("billing.action.updatePayment")}
                </Button>
              </AlertActions>
            )}
          </Show>
        </Alert>
      </Show>
      <Show when={props.used > props.license.users}>
        <Alert tone="warning">
          <AlertIcon>
            <TriangleAlert aria-hidden="true" />
          </AlertIcon>
          <AlertContent>
            <AlertDescription>
              {isOneUser(props.license)
                ? t("billing.license.overLimitOneUser", { used: props.used })
                : t("billing.license.overLimit", { used: props.used, users: props.license.users })}
            </AlertDescription>
          </AlertContent>
          <AlertActions>
            <Button
              type="button"
              size="sm"
              disabled={props.store.state.pending !== null}
              onClick={() => props.onChangeUsers()}
            >
              {isOneUser(props.license)
                ? t("billing.license.action.changeToTeam")
                : t("billing.license.action.changeUsers")}
            </Button>
          </AlertActions>
        </Alert>
      </Show>
    </>
  );
}

function LicenseCreditsLine(props: { users: number }): JSX.Element {
  const { t, format } = useText();
  return (
    <div>
      <dt>{licenseCreditsText({ t, format }, props.users)}</dt>
      <dd>{t("billing.license.credits.included")}</dd>
    </div>
  );
}

function LicenseIcon(props: { offer?: boolean }): JSX.Element {
  return (
    <ItemMedia>
      <span class="billing-license-icon">
        <Show when={props.offer} fallback={<ShieldCheck aria-hidden="true" />}>
          <BriefcaseBusiness aria-hidden="true" />
        </Show>
      </span>
    </ItemMedia>
  );
}

function ActiveLicenseRow(props: {
  license: License;
  used: number;
  pending: string | null;
  onShowUsers: () => void;
  onChangeUsers: () => void;
  onChangePlan: () => void;
  onManagePayment: (() => void) | undefined;
  onCancel: () => void;
  onRenew: () => void;
}): JSX.Element {
  const { t, format } = useText();
  const badge = () => STATUS_BADGE[props.license.status];
  const plan = () => licensePlanOf(props.license);
  const price = () => {
    if (plan().interval === "month") {
      return t("billing.server.price.month", {
        amount: formatMinorMoney(format, props.license.amount, props.license.currency),
      });
    }
    const amount = licensePeriodAmount(plan(), props.license.users, props.license.currency);
    return t("billing.server.price.year", { amount: formatMinorMoney(format, amount, props.license.currency) });
  };
  const periodEnd = () => {
    const end = props.license.currentPeriodEnd;
    if (end === null) return null;
    if (props.license.status === "trialing" && !props.license.cancelAtPeriodEnd)
      return t("billing.license.trial.until", { date: format.date(end, LICENSE_TRIAL_DATE_FORMAT) });
    const date = format.date(end, { dateStyle: "long" });
    return props.license.cancelAtPeriodEnd ? t("billing.server.ends", { date }) : t("billing.server.renews", { date });
  };
  return (
    <ItemGroup class="billing-license-row">
      <Item>
        <LicenseIcon />
        <ItemContent>
          <div class="billing-server-title">
            <ItemTitle>{t(TIER_TITLE[plan().tier])}</ItemTitle>
            <Show when={badge()}>{(item) => <Badge variant={item().variant}>{t(item().text)}</Badge>}</Show>
          </div>
          <ItemDescription>
            {t("billing.license.work.used", {
              used: format.number(props.used),
              users: format.number(props.license.users),
            })}
          </ItemDescription>
          <Show when={props.license.status === "active"}>
            <ItemDescription>{licenseCreditsText({ t, format }, props.license.users)}</ItemDescription>
          </Show>
          <Show when={periodEnd()}>{(line) => <ItemDescription>{line()}</ItemDescription>}</Show>
        </ItemContent>
        <ItemActions>
          <Text as="span" variant="label" class="billing-server-price">
            {price()}
          </Text>
          <Show when={props.pending}>
            <Spinner size="sm" label={t("billing.license.saving")} />
          </Show>
          <Show when={props.used < props.license.users}>
            <Button type="button" size="sm" disabled={props.pending !== null} onClick={() => props.onShowUsers()}>
              {t("billing.license.action.users")}
            </Button>
          </Show>
          <DropdownMenu.Root placement="bottom-end" gutter={4}>
            <DropdownMenu.Trigger
              class={buttonVariants({ variant: "ghost", size: "icon-sm" })}
              aria-label={t("billing.license.action.menu")}
              disabled={props.pending !== null}
            >
              <Ellipsis aria-hidden="true" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content class="billing-license-menu">
                <DropdownMenu.Item onSelect={() => props.onShowUsers()}>
                  <UsersRound aria-hidden="true" />
                  {t("billing.license.action.users")}
                </DropdownMenu.Item>
                <Show when={plan().tier === "team"}>
                  <DropdownMenu.Item onSelect={() => props.onChangeUsers()}>
                    <SlidersHorizontal aria-hidden="true" />
                    {t("billing.license.action.changeUsers")}
                  </DropdownMenu.Item>
                </Show>
                <Show when={plan().tier !== "team" || plan().interval === "month"}>
                  <DropdownMenu.Item onSelect={() => props.onChangePlan()}>
                    <Zap aria-hidden="true" />
                    {plan().tier === "team"
                      ? t("billing.license.action.changeToYear")
                      : t("billing.license.action.changeToTeam")}
                  </DropdownMenu.Item>
                </Show>
                <Show when={props.onManagePayment}>
                  {(manage) => (
                    <DropdownMenu.Item onSelect={() => manage()()}>
                      <CreditCard aria-hidden="true" />
                      {t("billing.action.updatePayment")}
                    </DropdownMenu.Item>
                  )}
                </Show>
                <Show
                  when={!props.license.cancelAtPeriodEnd}
                  fallback={
                    <DropdownMenu.Item onSelect={() => props.onRenew()}>
                      <RotateCcw aria-hidden="true" />
                      {t("billing.license.action.renew")}
                    </DropdownMenu.Item>
                  }
                >
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item class="ui-action-menu-danger" onSelect={() => props.onCancel()}>
                    <OctagonX aria-hidden="true" />
                    {t("billing.license.action.cancel")}
                  </DropdownMenu.Item>
                </Show>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </ItemActions>
      </Item>
    </ItemGroup>
  );
}

function LicenseOffer(props: {
  state: LicenseState;
  store: LicenseStore;
  startBuying: boolean;
  startOrder: PricingOrder | undefined;
  billingDetails: BillingDetailsCalls | undefined;
  onContactUs: (() => void) | undefined;
}): JSX.Element {
  const { t, format } = useText();
  const [buying, setBuying] = createSignal(untrack(() => props.startBuying));
  const endedLicense = () => {
    const license = props.state.license;
    return license?.currentPeriodEnd ? { license, end: license.currentPeriodEnd } : null;
  };
  const owners = () => props.state.coveredBy.map((coverage) => coverage.ownerName ?? coverage.ownerEmail);
  if (untrack(() => props.startBuying)) props.store.track("buy_opened");
  return (
    <ItemGroup class="billing-license-row">
      <Item>
        <LicenseIcon />
        <Switch>
          <Match when={owners().length > 0}>
            <ItemContent>
              <div class="billing-server-title">
                <ItemTitle>{t("billing.license.covered.title")}</ItemTitle>
                <Badge variant="outline">{t("billing.license.current")}</Badge>
              </div>
              <ItemDescription>
                {t("billing.license.covered.description", { owners: format.list(owners()) })}
              </ItemDescription>
            </ItemContent>
          </Match>
          <Match when={endedLicense()}>
            {(ended) => (
              <ItemContent>
                <div class="billing-server-title">
                  <ItemTitle>{t(TIER_TITLE[licensePlanOf(ended().license).tier])}</ItemTitle>
                  <Badge variant="secondary">{t("billing.license.status.ended")}</Badge>
                </div>
                <ItemDescription>
                  {t("billing.license.ended", { date: format.date(ended().end, { dateStyle: "long" }) })}
                </ItemDescription>
              </ItemContent>
            )}
          </Match>
          <Match when>
            <ItemContent>
              <div class="billing-server-title">
                <ItemTitle>{t("billing.license.personal.title")}</ItemTitle>
                <Badge variant="outline">{t("billing.license.current")}</Badge>
              </div>
              <ItemDescription>{t("billing.license.personal.description")}</ItemDescription>
            </ItemContent>
          </Match>
        </Switch>
      </Item>
      <Item>
        <LicenseIcon offer />
        <ItemContent>
          <div class="billing-server-title">
            <ItemTitle>{t("billing.license.offer.title")}</ItemTitle>
            <Show when={props.state.trialEnd}>
              {(end) => (
                <Badge variant="secondary">
                  {t("billing.license.trial.until", { date: format.date(end(), LICENSE_TRIAL_DATE_FORMAT) })}
                </Badge>
              )}
            </Show>
          </div>
          <ItemDescription>
            {t("billing.license.offer.description", { count: format.number(LICENSE_INCLUDED_USERS) })}
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          <Button
            type="button"
            size="sm"
            variant={owners().length > 0 ? "outline" : "default"}
            aria-haspopup="dialog"
            onClick={() => {
              setBuying(true);
              props.store.track("buy_opened");
            }}
          >
            {t("billing.license.buy")}
          </Button>
        </ItemActions>
      </Item>
      <Show when={buying()}>
        <BuyLicenseDialog
          state={props.state}
          store={props.store}
          order={props.startOrder}
          billingDetails={props.billingDetails}
          onContactUs={props.onContactUs}
          onClose={() => setBuying(false)}
        />
      </Show>
    </ItemGroup>
  );
}

export function BuyLicenseDialog(props: {
  state: LicenseState;
  store: LicenseStore;
  order?: PricingOrder | undefined;
  billingDetails: BillingDetailsCalls | undefined;
  onContactUs: (() => void) | undefined;
  onCheckoutClick?: (interval: BillingInterval) => void;
  onClose: (reason: "dismissed" | "checkout") => void;
}): JSX.Element {
  const { t, format } = useText();
  const start = untrack(() => props.order);
  const minimum = untrack(() => Math.min(SLIDER_MAX, licenseOrderFor(Math.max(1, props.state.used)).users));
  const [people, setPeople] = createSignal(Math.max(minimum, start?.license?.users ?? minimum));
  const [chosenInterval, setChosenInterval] = createSignal<BillingInterval | undefined>(start?.interval);
  const interval = (): BillingInterval => chosenInterval() ?? props.state.defaultInterval ?? "year";
  const currency = untrack(() => licenseCurrency(props.state, start?.currency));
  const contact = () => people() > LICENSE_MAX_USERS;
  const order = () => licenseOrderFor(people());
  const plan = (): LicensePlan => ({ tier: order().tier, interval: interval(), bundle: props.state.bundle ?? false });
  const list = () => licenseListMonthly(order().tier, order().users, currency);
  const monthly = () => licenseOrderMonthly(plan(), order().users, currency);
  const dueToday = () => licensePeriodAmount(plan(), order().users, currency);
  const money = (amount: number) => formatMinorMoney(format, amount, currency);
  const trialEnd = () => props.state.trialEnd;
  const details = createBillingDetailsForm(() => props.billingDetails);
  async function confirm(): Promise<void> {
    if (contact()) {
      props.onContactUs?.();
      return;
    }
    if (!(await details.save())) return;
    const request: LicenseCheckoutRequest = {
      users: order().users,
      currency,
      tier: order().tier,
      interval: interval(),
    };
    if (await props.store.openCheckout(request, props.state.defaultInterval)) props.onClose("checkout");
  }
  onSettled(() => {
    const license = start?.license;
    if (!license || start.currency !== currency || license.users < minimum) return;
    if (untrack(() => props.state.coveredBy.length) !== 0) return;
    void details.loaded.then((country) => {
      if (country) void confirm();
    });
  });
  const confirmLabel = () => {
    if (contact()) return t("billing.license.contact.action");
    return trialEnd() ? t("billing.license.trial.confirm") : t("billing.license.buy.confirm");
  };
  return (
    <ConfirmDialog
      open
      tone="default"
      icon={<ShieldCheck />}
      title={t("billing.license.buy")}
      description={t("billing.license.buy.description")}
      confirmLabel={confirmLabel()}
      pendingLabel={t("billing.opening")}
      pending={props.store.state.pending === "checkout" || details.saving()}
      error={details.error() ?? props.store.state.actionError ?? undefined}
      onCancel={() => {
        props.store.clearActionError();
        props.onClose("dismissed");
      }}
      onConfirm={() => {
        if (!contact()) props.onCheckoutClick?.(interval());
        return confirm();
      }}
    >
      <div class="billing-license-change">
        <HostedBillingSwitch
          billing={interval() === "year" ? "yearly" : "monthly"}
          discountPercent={LICENSE_YEAR_DISCOUNT_PERCENT}
          disabled={props.store.state.pending !== null}
          onChange={(billing) => setChosenInterval(billing === "yearly" ? "year" : "month")}
        />
        <SliderField
          label={t("billing.license.users.label")}
          value={people()}
          minValue={minimum}
          maxValue={SLIDER_MAX}
          disabled={props.store.state.pending !== null}
          formatValue={(value) =>
            value > LICENSE_MAX_USERS
              ? t("billing.license.change.more", { count: LICENSE_MAX_USERS })
              : format.number(value)
          }
          onChange={setPeople}
        />
        <div class="billing-license-quote">
          <Show
            when={!contact()}
            fallback={
              <p class="billing-license-total">
                <span class="billing-license-total-amount">{t("billing.license.change.custom")}</span>
              </p>
            }
          >
            <dl class="billing-license-lines">
              <div>
                <dt>
                  <Show when={order().tier === "team"} fallback={t("billing.license.tier.starter.title")}>
                    {t("billing.license.tier.team.title")}
                  </Show>
                </dt>
                <dd>
                  <Show when={list() !== monthly()}>
                    <s>{money(list())}</s>
                  </Show>
                </dd>
              </div>
              <Show when={!trialEnd()}>
                <LicenseCreditsLine users={order().users} />
              </Show>
              <Show when={trialEnd()}>
                {(end) => (
                  <div>
                    <dt>{t("billing.license.trial.until", { date: format.date(end(), LICENSE_TRIAL_DATE_FORMAT) })}</dt>
                    <dd>{money(0)}</dd>
                  </div>
                )}
              </Show>
            </dl>
            <p class="billing-license-total">
              <span class="billing-license-total-amount">{money(monthly())}</span>
              <Text as="span" variant="caption" tone="muted">
                {interval() === "year" ? t("billing.order.unit.monthBilledYearly") : t("billing.order.unit.month")}
              </Text>
            </p>
            <Show when={!trialEnd()}>
              <dl class="billing-license-lines">
                <div>
                  <dt>{t("billing.license.dueToday")}</dt>
                  <dd>{money(dueToday())}</dd>
                </div>
              </dl>
            </Show>
          </Show>
        </div>
        <Show when={props.billingDetails && !contact()}>
          <BillingDetailsFields
            value={details.draft()}
            disabled={props.store.state.pending !== null || details.saving()}
            onChange={details.edit}
          />
        </Show>
      </div>
    </ConfirmDialog>
  );
}

function Quote(props: {
  plan: LicensePlan;
  users: number;
  currency: BillingCurrency;
  withCredits: boolean;
}): JSX.Element {
  const { t, format } = useText();
  const included = () => licenseIncludedUsers(props.plan.tier);
  const extra = () => props.users - included();
  const price = () => licensePlanPrice(props.plan, props.currency);
  const money = (amount: number) => formatMinorMoney(format, amount, props.currency);
  return (
    <div class="billing-license-quote">
      <dl class="billing-license-lines">
        <div>
          <dt>{t("billing.license.line.base", { count: included() })}</dt>
          <dd>{money(price().base)}</dd>
        </div>
        <Show when={extra() > 0}>
          <div>
            <dt>
              {t("billing.license.line.extra", { extra: format.number(extra()), price: money(price().extraUser) })}
            </dt>
            <dd>{money(extra() * price().extraUser)}</dd>
          </div>
        </Show>
        <Show when={props.withCredits}>
          <LicenseCreditsLine users={props.users} />
        </Show>
      </dl>
      <p class="billing-license-total">
        <span class="billing-license-total-amount">
          {money(licensePeriodAmount(props.plan, props.users, props.currency))}
        </span>
        <Text as="span" variant="caption" tone="muted">
          {props.plan.interval === "year"
            ? t("billing.license.total.year", { currency: props.currency.toUpperCase() })
            : t("billing.license.total.month", { currency: props.currency.toUpperCase() })}
        </Text>
      </p>
    </div>
  );
}

const SLIDER_MAX = LICENSE_MAX_USERS + 1;

function ChangeUsersDialog(props: {
  license: License;
  minimum: number;
  used: number;
  store: LicenseStore;
  onContactUs: (() => void) | undefined;
  onClose: () => void;
}): JSX.Element {
  const { t, format } = useText();
  const [users, setUsers] = createSignal(untrack(() => Math.max(props.license.users, props.minimum)));
  const contact = () => users() > LICENSE_MAX_USERS;
  const money = (amount: number) => formatMinorMoney(format, amount, props.license.currency);
  return (
    <ConfirmDialog
      open
      tone="default"
      icon={<UsersRound />}
      title={t("billing.license.change.title")}
      description={t("billing.license.change.description", {
        users: format.number(props.license.users),
        amount: money(props.license.amount),
      })}
      confirmLabel={contact() ? t("billing.license.contact.action") : t("common.save")}
      pendingLabel={t("billing.license.saving")}
      pending={props.store.state.pending === "users"}
      error={props.store.state.actionError ?? undefined}
      onCancel={() => {
        props.store.clearActionError();
        props.onClose();
      }}
      onConfirm={async () => {
        if (contact()) {
          props.onContactUs?.();
          return;
        }
        if (users() === props.license.users || (await props.store.setUsers(users()))) props.onClose();
      }}
    >
      <div class="billing-license-change">
        <SliderField
          label={t("billing.license.users.label")}
          value={users()}
          minValue={props.minimum}
          maxValue={SLIDER_MAX}
          disabled={props.store.state.pending !== null}
          formatValue={(value) =>
            value > LICENSE_MAX_USERS
              ? t("billing.license.change.more", { count: LICENSE_MAX_USERS })
              : format.number(value)
          }
          onChange={setUsers}
        />
        <Show when={props.used > LICENSE_INCLUDED_USERS}>
          <Text variant="caption" tone="muted">
            {t("billing.license.change.minimum", { used: format.number(props.used) })}
          </Text>
        </Show>
        <Show
          when={!contact()}
          fallback={
            <div class="billing-license-quote">
              <p class="billing-license-total">
                <span class="billing-license-total-amount">{t("billing.license.change.custom")}</span>
              </p>
              <Text variant="caption" tone="muted">
                {t("billing.license.change.customDescription", { count: LICENSE_MAX_USERS })}
              </Text>
            </div>
          }
        >
          <Quote
            plan={licensePlanOf(props.license)}
            users={users()}
            currency={props.license.currency}
            withCredits={props.license.status === "active"}
          />
          <Show when={users() !== props.license.users}>
            <Text variant="caption" tone="muted">
              <Switch>
                <Match when={users() < props.license.users}>{t("billing.license.change.decrease")}</Match>
                <Match when={licensePlanOf(props.license).interval === "year"}>
                  {t("billing.license.change.increaseYear")}
                </Match>
                <Match when>{t("billing.license.change.increase")}</Match>
              </Switch>
            </Text>
          </Show>
        </Show>
      </div>
    </ConfirmDialog>
  );
}

function ChangePlanDialog(props: {
  license: License;
  minimum: number;
  store: LicenseStore;
  onClose: () => void;
}): JSX.Element {
  const { t, format } = useText();
  const toTeam = () => isOneUser(props.license);
  const [interval, setInterval] = createSignal<BillingInterval>(
    untrack(() => (toTeam() ? licensePlanOf(props.license).interval : "year")),
  );
  const [users, setUsers] = createSignal(untrack(() => Math.max(props.license.users, props.minimum)));
  const plan = (): LicensePlan => ({ tier: "team", interval: interval(), bundle: licensePlanOf(props.license).bundle });
  return (
    <ConfirmDialog
      open
      tone="default"
      icon={<Zap />}
      title={toTeam() ? t("billing.license.action.changeToTeam") : t("billing.license.action.changeToYear")}
      description={
        toTeam()
          ? t("billing.license.plan.teamDescription", { min: LICENSE_INCLUDED_USERS, max: LICENSE_MAX_USERS })
          : t("billing.license.plan.yearDescription", { percent: LICENSE_YEAR_DISCOUNT_PERCENT })
      }
      confirmLabel={t("billing.license.plan.confirm")}
      pendingLabel={t("billing.license.saving")}
      pending={props.store.state.pending === "plan"}
      error={props.store.state.actionError ?? undefined}
      onCancel={() => {
        props.store.clearActionError();
        props.onClose();
      }}
      onConfirm={async () => {
        if (await props.store.changePlan({ interval: interval(), users: users() })) props.onClose();
      }}
    >
      <div class="billing-license-change">
        <Show when={toTeam() && licensePlanOf(props.license).interval === "month"}>
          <HostedBillingSwitch
            billing={interval() === "year" ? "yearly" : "monthly"}
            discountPercent={LICENSE_YEAR_DISCOUNT_PERCENT}
            disabled={props.store.state.pending !== null}
            onChange={(billing) => setInterval(billing === "yearly" ? "year" : "month")}
          />
        </Show>
        <SliderField
          label={t("billing.license.users.label")}
          value={users()}
          minValue={props.minimum}
          maxValue={LICENSE_MAX_USERS}
          disabled={props.store.state.pending !== null}
          formatValue={(value) => format.number(value)}
          onChange={setUsers}
        />
        <Quote
          plan={plan()}
          users={users()}
          currency={props.license.currency}
          withCredits={props.license.status === "active"}
        />
        <Text variant="caption" tone="muted">
          {t("billing.license.plan.charge")}
        </Text>
      </div>
    </ConfirmDialog>
  );
}

function RemoveLicenseDialog(props: {
  user: LicenseUser;
  store: LicenseStore;
  onRemoved: (email: string) => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useText();
  return (
    <ConfirmDialog
      open
      icon={<UsersRound />}
      title={
        props.user.owner
          ? t("billing.license.remove.titleSelf")
          : t("billing.license.remove.title", { email: props.user.email })
      }
      description={
        props.user.owner ? t("billing.license.remove.descriptionSelf") : t("billing.license.remove.description")
      }
      confirmLabel={t("billing.license.remove.confirm")}
      confirmIcon={false}
      cancelLabel={t("common.cancel")}
      pendingLabel={t("billing.license.saving")}
      pending={props.store.state.pending === "seat"}
      error={props.store.state.actionError ?? undefined}
      initialFocus="cancel"
      onCancel={() => {
        props.store.clearActionError();
        props.onClose();
      }}
      onConfirm={async () => {
        const { email } = props.user;
        if (!(await props.store.changeSeat({ action: "remove", email }))) return;
        props.onRemoved(email);
        props.onClose();
      }}
    >
      <Text variant="caption" tone="muted">
        {t("billing.license.remove.next")}
      </Text>
    </ConfirmDialog>
  );
}

function LicensePeopleDialog(props: {
  users: LicenseUser[];
  license: License;
  store: LicenseStore;
  notice: string | null;
  onNotice: (notice: string | null) => void;
  onAddSeats: () => void;
  onRemove: (user: LicenseUser) => void;
  onClose: () => void;
}): JSX.Element {
  const { t, format } = useText();
  const [email, setEmail] = createSignal("");
  const [emailError, setEmailError] = createSignal<string>();
  const pending = () => props.store.state.pending !== null;
  const unassigned = () => Math.max(0, props.license.users - props.users.length);
  let emailInput: HTMLInputElement | undefined;
  let content: HTMLElement | undefined;
  const close = () => {
    props.store.clearActionError();
    props.onClose();
  };
  async function assign(): Promise<void> {
    if (pending() || unassigned() === 0) return;
    const assigned = normalizeEmailAddress(email());
    if (!assigned) {
      setEmailError(t("account.login.emailInvalid"));
      return;
    }
    props.onNotice(null);
    if (!(await props.store.changeSeat({ action: "assign", email: assigned }))) return;
    setEmail("");
    props.onNotice(t("billing.license.users.assigned", { email: assigned }));
  }
  return (
    <Dialog.Root open onOpenChange={(open) => !open && close()}>
      <Dialog.Portal>
        <Dialog.Overlay class="ui-confirm-dialog-overlay">
          <Dialog.Content
            as="section"
            ref={(element: HTMLElement) => {
              content = element;
            }}
            tabindex={-1}
            class="billing-license-people"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              (emailInput?.readOnly ? content : emailInput)?.focus({ preventScroll: true });
            }}
          >
            <header class="billing-license-people-header">
              <div class="billing-license-people-heading">
                <Dialog.Title as="h2" class="billing-license-people-title">
                  {t("billing.license.users.title")}
                </Dialog.Title>
                <Dialog.Description class="billing-license-people-count">
                  {t("billing.license.work.used", {
                    used: format.number(props.users.length),
                    users: format.number(props.license.users),
                  })}
                </Dialog.Description>
              </div>
              <IconButton label={t("common.close")} variant="ghost" onClick={close}>
                <X />
              </IconButton>
            </header>
            <form
              class="billing-license-people-form"
              novalidate
              onSubmit={(event) => {
                event.preventDefault();
                void assign();
              }}
            >
              <Field label={<span class="sr-only">{t("billing.license.users.email")}</span>} error={emailError()}>
                <div class="billing-license-assign">
                  <Input
                    ref={(element) => {
                      emailInput = element;
                    }}
                    type="email"
                    autocomplete="off"
                    placeholder={EMAIL_PLACEHOLDER}
                    value={email()}
                    readonly={unassigned() === 0}
                    onValueChange={(value) => {
                      setEmail(value);
                      setEmailError(undefined);
                      if (value) props.onNotice(null);
                    }}
                  />
                  <Button type="submit" size="sm" disabled={pending() || unassigned() === 0 || email().trim() === ""}>
                    {t("billing.license.users.assign")}
                  </Button>
                </div>
              </Field>
              <Show when={!emailError()}>
                <p class="billing-license-people-hint" role="status" data-done={props.notice ? "" : undefined}>
                  <Show when={props.notice}>
                    <Check aria-hidden="true" />
                  </Show>
                  {props.notice ?? t("billing.license.users.description")}
                </p>
              </Show>
            </form>
            <Show when={props.store.state.actionError}>
              {(message) => (
                <Alert tone="danger" role="alert">
                  <AlertIcon>
                    <TriangleAlert aria-hidden="true" />
                  </AlertIcon>
                  <AlertContent>
                    <AlertDescription>{message()}</AlertDescription>
                  </AlertContent>
                </Alert>
              )}
            </Show>
            <Show when={props.users.length > 0}>
              <ul class="billing-license-people-list">
                <For each={props.users}>
                  {(user) => (
                    <li class="billing-license-person">
                      <span class="billing-license-person-media" aria-hidden="true">
                        <UserAvatar
                          user={{ name: user.name, email: user.email, avatarUrl: null }}
                          class="billing-license-person-avatar"
                        />
                        <LicensedStar class="billing-license-person-star" />
                      </span>
                      <span class="billing-license-person-text">
                        <span class="billing-license-person-name">
                          <bdi>{user.name ?? user.email}</bdi>
                          <Show when={user.owner}>
                            <Badge variant="secondary">{t("billing.license.users.owner")}</Badge>
                          </Show>
                        </span>
                        <Show when={user.name}>
                          <span class="billing-license-person-email">{user.email}</span>
                        </Show>
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        class="billing-license-person-remove"
                        aria-label={t("billing.license.users.remove", { email: user.email })}
                        disabled={pending()}
                        onClick={() => props.onRemove(user)}
                      >
                        {t("common.remove")}
                      </Button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <footer class="billing-license-people-footer">
              <Show when={unassigned() > 0}>
                <span class="billing-license-person-media" data-unassigned="" aria-hidden="true">
                  <LicensedStar />
                </span>
              </Show>
              <span class="billing-license-people-unassigned">
                {unassigned() > 0
                  ? t("billing.license.users.unassigned", { count: unassigned() })
                  : t("billing.license.users.full")}
              </span>
              <Button type="button" size="sm" variant="outline" disabled={pending()} onClick={() => props.onAddSeats()}>
                {isOneUser(props.license)
                  ? t("billing.license.action.changeToTeam")
                  : t("billing.license.action.changeUsers")}
              </Button>
            </footer>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
