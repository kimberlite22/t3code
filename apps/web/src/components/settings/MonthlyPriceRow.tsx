import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { planMonthlyPriceUsd } from "@t3tools/shared/usageLimits";
import { useGT } from "gt-react";
import { useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { serverEnvironment } from "../../state/server";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { SettingsRow } from "./settingsLayout";

const PRICE_FORMAT = {
  style: "currency",
  currency: "USD",
  trailingZeroDisplay: "stripIfInteger",
} as const;

export function MonthlyPriceRow({
  environmentId,
  instance,
  provider,
  disabled,
  onUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly instance: ProviderInstanceConfig;
  readonly provider: ServerProvider | undefined;
  readonly disabled: boolean;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  const locale = useFormattingLocale() ?? "en-US";
  const { monthlyPriceUsd, ...rest } = instance;
  const saved = monthlyPriceUsd ?? null;
  const [field, setField] = useState({ saved, draft: saved });
  if (field.saved !== saved) setField({ saved, draft: saved });
  const supported =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .providerMonthlyPrice === true;
  if (!supported) return null;
  const known = planMonthlyPriceUsd(provider?.auth.label, provider?.usageLimits?.windows ?? []);
  const commit = async (next: number | null) => {
    if (next === saved) return;
    const updated = await onUpdate(next === null ? rest : { ...rest, monthlyPriceUsd: next });
    if (!updated) setField({ saved, draft: saved });
  };
  return (
    <SettingsRow
      title={gt`Monthly price`}
      description={gt`Shows how much of your use is subsidized, in a thread's usage. Leave empty to use the plan's list price.`}
      control={
        <NumberField
          value={field.draft}
          min={0}
          locale={locale}
          format={PRICE_FORMAT}
          size="sm"
          className="w-24"
          disabled={disabled}
          onValueChange={(draft) => setField({ saved, draft })}
          onValueCommitted={(next) => void commit(next)}
        >
          <NumberFieldGroup>
            <NumberFieldInput
              aria-label={gt`Monthly price in US dollars`}
              placeholder={
                known === null
                  ? undefined
                  : new Intl.NumberFormat(locale, PRICE_FORMAT).format(known)
              }
              onKeyDown={commitNumberFieldOnEnter}
            />
          </NumberFieldGroup>
        </NumberField>
      }
    />
  );
}
