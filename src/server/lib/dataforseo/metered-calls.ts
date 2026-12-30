import { waitUntil } from "cloudflare:workers";
import {
  type CreditFeature,
  mapDataforseoPathToCreditFeature,
} from "@/shared/billing-credit-features";
import { creditsForProviderUsd } from "@/shared/billing";
import {
  getOrCreateOrganizationCustomer,
  reserveUsageCredits,
  settleUsageCredits,
  type BillingCustomerContext,
} from "@/server/billing/subscription";
import {
  DataforseoChargedTaskError,
  type DataforseoApiCallCost,
  type DataforseoApiResponse,
} from "@/server/lib/dataforseo/envelope";
import { isHostedServerAuthMode } from "@/server/lib/runtime-env";
import { AppError } from "@/server/lib/errors";
export type SerpBillingReceipt = {
  source: "provider" | "cache" | "not_called" | "unknown";
  providerCostUsd: number | null;
  creditsCharged: number | null;
  settlementStatus:
    | "confirmed"
    | "pending"
    | "not_applicable"
    | "not_required"
    | "unknown";
  settlementRef: string | null;
};

/**
 * The one seam every DataForSEO charge passes through (hosted mode only).
 * Order: reserve the estimate on the org's credits -> provider calls -> settle
 * the hold on their real cost. The hold is atomic in Autumn, so concurrent
 * calls cannot all pass on one stale balance reading.
 *
 * A batch of calls shares one hold and one settle per credit pool it draws
 * on, with each call placed and refused as its own hold would be (see
 * reserveUsageCredits): holding and settling per call sent up to 40 Autumn
 * requests per rank check batch, and enough of them hit the SDK's timeout to
 * drop charges.
 */
export async function meterDataforseoCalls<T>(
  customer: BillingCustomerContext,
  executes: Array<() => Promise<DataforseoApiResponse<T>>>,
  callCredits: number[],
  creditFeature?: CreditFeature,
  receipts?: SerpBillingReceipt[],
): Promise<PromiseSettledResult<T>[]> {
  if (executes.length === 0) return [];
  const isHostedMode = await isHostedServerAuthMode();

  if (!isHostedMode) {
    return Promise.allSettled(
      executes.map(async (execute, index) => {
        try {
          const result = await execute();
          if (receipts)
            receipts[index] = {
              source: "provider",
              providerCostUsd: result.billing.costUsd,
              creditsCharged: null,
              settlementStatus: "not_applicable",
              settlementRef: null,
            };
          return result.data;
        } catch (error) {
          if (receipts)
            receipts[index] = {
              source:
                error instanceof DataforseoChargedTaskError
                  ? "provider"
                  : "unknown",
              providerCostUsd:
                error instanceof DataforseoChargedTaskError
                  ? error.billing.costUsd
                  : null,
              creditsCharged: null,
              settlementStatus: "not_applicable",
              settlementRef: null,
            };
          throw error;
        }
      }),
    );
  }

  const billingCustomer = await getOrCreateOrganizationCustomer(customer);
  let reservation: Awaited<ReturnType<typeof reserveUsageCredits>>;
  try {
    reservation = await reserveUsageCredits({
      customer,
      customerId: billingCustomer.id,
      callCredits,
      creditFeature,
    });
  } catch (error) {
    if (receipts)
      for (let index = 0; index < executes.length; index++)
        receipts[index] = {
          source: "not_called",
          providerCostUsd: 0,
          creditsCharged: 0,
          settlementStatus: "not_required",
          settlementRef: null,
        };
    throw error;
  }
  const { holds, refusedCalls } = reservation;

  const work = (async () => {
    const billed: Array<DataforseoApiCallCost | null> = executes.map(
      () => null,
    );
    const settled = await Promise.allSettled(
      executes.map(async (execute, index) => {
        if (refusedCalls.includes(index)) {
          if (receipts)
            receipts[index] = {
              source: "not_called",
              providerCostUsd: 0,
              creditsCharged: 0,
              settlementStatus: "not_required",
              settlementRef: null,
            };
          throw new AppError("INSUFFICIENT_CREDITS");
        }
        try {
          const result = await execute();
          billed[index] = result.billing;
          return result.data;
        } catch (error) {
          // Transport / auth / upstream failure: nothing was billed.
          if (!(error instanceof DataforseoChargedTaskError)) throw error;
          // A malformed request (DataForSEO "Invalid Field: ...") that
          // DataForSEO did not bill returns no value to the customer, so don't
          // charge — surface it as a non-reportable VALIDATION_ERROR. If
          // DataForSEO still billed us (costUsd > 0), charge that cost so the
          // spend stays metered and visible instead of silently eaten.
          if (error.isInvalidField && error.billing.costUsd <= 0) {
            throw new AppError("VALIDATION_ERROR", error.message);
          }
          billed[index] = error.billing;
          throw error;
        }
      }),
    );

    for (const hold of holds) {
      const costs = hold.callIndexes
        .map((index) => billed[index])
        .filter((cost) => cost !== null);
      const receipt = await settleUsageCredits({
        customer,
        hold,
        creditFeature:
          creditFeature ??
          (costs.length > 0
            ? mapDataforseoPathToCreditFeature(costs[0].path)
            : undefined),
        costs,
      });
      if (receipts)
        for (const index of hold.callIndexes) {
          const cost = billed[index];
          receipts[index] = {
            source: cost ? "provider" : "unknown",
            providerCostUsd: cost?.costUsd ?? null,
            creditsCharged: receipt.settled
              ? cost
                ? creditsForProviderUsd(cost.costUsd)
                : 0
              : null,
            settlementStatus: receipt.settled ? "confirmed" : "pending",
            settlementRef: receipt.receiptRef,
          };
        }
    }
    return settled;
  })();

  // Register the calls + settle with the request: workerd cancels pending I/O
  // once the client goes away, and a hold that never settles would let a
  // disconnect-after-dispatch skip the deduction. The rejection is handled by
  // the await below; the background handle only keeps the chain alive.
  try {
    waitUntil(work.catch(() => undefined));
  } catch {
    // No request context (Workflow step, tests): the await below runs it.
  }
  return await work;
}
