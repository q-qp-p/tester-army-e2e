import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

type PaymentSheetOptions = {
  requireBillingAddress?: boolean;
};

type PaymentSheetResult = {
  status: "authorized" | "dismissed";
  billingPostalCode: string | null;
};

type ApplePayLabModule = {
  canMakePayments(): boolean;
  presentPaymentSheetAsync(options: PaymentSheetOptions): Promise<PaymentSheetResult>;
};

function getModule(): ApplePayLabModule {
  if (Platform.OS !== "ios") {
    throw new Error("Apple Pay is available only on iOS.");
  }
  const nativeModule = requireOptionalNativeModule<ApplePayLabModule>("ApplePayLab");
  if (!nativeModule) {
    throw new Error("Rebuild the iOS app to include the ApplePayLab module.");
  }
  return nativeModule;
}

export async function presentPaymentSheet(
  options: PaymentSheetOptions = {},
): Promise<PaymentSheetResult> {
  return getModule().presentPaymentSheetAsync(options);
}
