/** One row of the Providers screen. */
export interface ProviderStatus {
  id: string;
  status: string;
  detail?: string;
  [key: string]: unknown;
}

/** The rows of the Providers screen: the subscriptions' accounts (Google's included), then the keyed routers. */
export async function providerStatuses({
  transport,
  keyedRouters,
}: {
  transport: { subscriptionStatuses(): Promise<ProviderStatus[]> };
  keyedRouters: { statuses(): Promise<ProviderStatus[]> };
}): Promise<ProviderStatus[]> {
  const [subscriptions, keyed] = await Promise.all([
    transport.subscriptionStatuses(),
    keyedRouters.statuses(),
  ]);
  return [...subscriptions, ...keyed];
}
