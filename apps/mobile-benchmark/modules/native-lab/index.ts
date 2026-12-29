import { requireOptionalNativeModule } from "expo-modules-core";

export type NativeScreen = "swiftui" | "uikit" | "compose" | "views";

type NativeScreenResult = {
  closedBy: string;
  values: Record<string, string>;
};

type NativeLabModule = {
  presentAsync(screen: NativeScreen): Promise<NativeScreenResult>;
};

export async function presentNativeScreen(screen: NativeScreen): Promise<NativeScreenResult> {
  const nativeModule = requireOptionalNativeModule<NativeLabModule>("NativeLab");
  if (!nativeModule) {
    throw new Error("Rebuild the app to include the NativeLab module.");
  }
  return nativeModule.presentAsync(screen);
}
