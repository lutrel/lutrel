import { useBiometricRestore, useStore } from "@repo/client";
import {
  BiometricUnlockButton,
  type BottomSheetRef,
  BrandLockup,
  Button,
  Screen,
  SpectrumText,
  toast,
} from "@repo/ui-native";
import { FIELD_COLORS } from "@repo/ui-shared";
import { logError } from "@repo/util";
import { ShieldCheck } from "lucide-react-native";
import { useRef, useState } from "react";
import { Alert, Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useCSSVariable } from "uniwind";
import { CreateLocalVaultSheet } from "@/features/auth/components/CreateLocalVaultSheet";
import { ProfileList } from "@/features/auth/components/ProfileList";
import { RecoverSheet, type RecoverSheetRef } from "@/features/auth/components/RecoverSheet";
import { SignInSheet } from "@/features/auth/components/SignInSheet";
import { SignUpSheet } from "@/features/auth/components/SignUpSheet";
import type { SignInSheetRef } from "@/features/auth/use-secret-key-field";

const HERO_SIZE = 40;
const HERO_LEADING = 38;
const HERO_TRACKING = -1.4;

const CHIPS = ["Zero-knowledge", "OPAQUE login", "End-to-end encrypted"];
const CHIP_DOTS = [FIELD_COLORS.pink, FIELD_COLORS.amber, FIELD_COLORS.cyan];

function HeroLine({ children }: { children: string }) {
  return (
    <Text
      className="font-display text-foreground"
      style={{ fontSize: HERO_SIZE, lineHeight: HERO_LEADING, letterSpacing: HERO_TRACKING }}
    >
      {children}
    </Text>
  );
}

/** Web's auth screen at phone width: display hero, chips. */
export default function LoginScreen() {
  const insets = useSafeAreaInsets();
  const muted = useCSSVariable("--color-muted-foreground") as string;
  const signInRef = useRef<SignInSheetRef>(null);
  const signUpRef = useRef<BottomSheetRef>(null);
  const recoverRef = useRef<RecoverSheetRef>(null);
  const localVaultRef = useRef<BottomSheetRef>(null);
  const [recoverLocal, setRecoverLocal] = useState(false);
  const { profile, accountKeyMaterial, profiles, selectProfile } = useStore();
  const hasStoredVault = profile !== null && accountKeyMaterial !== null;
  const biometric = useBiometricRestore();

  async function biometricUnlock() {
    try {
      if ((await biometric.unlock()) === "unavailable")
        toast.error("Unlock with your password this time.");
    } catch (e) {
      logError("Biometric unlock failed", e);
      toast.error("That didn't work. Unlock with your password.");
    }
  }

  async function pickProfile(profileId: string) {
    try {
      await selectProfile(profileId);
    } catch (e) {
      logError("Opening the profile failed", e);
      Alert.alert("That vault couldn't be opened", "Please try again.");
      return;
    }
    signInRef.current?.showUnlock();
    signInRef.current?.triggerShowHide(true);
  }

  return (
    <Screen>
      <View
        className="flex-1 px-5"
        style={{ paddingTop: Math.max(insets.top, 24), paddingBottom: insets.bottom + 16 }}
      >
        <BrandLockup />

        <ScrollView
          className="flex-1"
          contentContainerClassName="flex-grow justify-center gap-5 py-4"
          showsVerticalScrollIndicator={false}
        >
          <View accessibilityRole="header">
            <HeroLine>An open-source</HeroLine>
            <SpectrumText
              fontSize={HERO_SIZE}
              lineHeight={HERO_LEADING}
              letterSpacing={HERO_TRACKING}
            >
              password manager
            </SpectrumText>
            <HeroLine>that works offline.</HeroLine>
          </View>
          <Text className="text-[16px] text-muted-foreground leading-6">
            Lutrel encrypts your vault on this device before anything leaves it. The server never
            learns your password — not even once.
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {CHIPS.map((chip, i) => (
              <View
                key={chip}
                className="flex-row items-center gap-2 rounded-full border border-foreground/12 bg-white/50 px-3.5 py-1.5 dark:border-white/12 dark:bg-white/5"
              >
                <View
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: CHIP_DOTS[i] }}
                />
                <Text className="text-foreground text-sm">{chip}</Text>
              </View>
            ))}
          </View>
          {profiles.length > 1 && (
            <ProfileList onPick={(profileId) => void pickProfile(profileId)} />
          )}
        </ScrollView>

        <View className="gap-3">
          {biometric.available && (
            <BiometricUnlockButton
              loading={biometric.unlocking}
              onPress={() => void biometricUnlock()}
            />
          )}
          <Button
            size="lg"
            variant={biometric.available ? "glass" : "default"}
            onPress={() => signInRef.current?.triggerShowHide(true)}
          >
            {hasStoredVault ? (biometric.available ? "Unlock with password" : "Unlock") : "Sign in"}
          </Button>
          <Button
            variant="glass"
            size="lg"
            onPress={() => signUpRef.current?.triggerShowHide(true)}
          >
            Create account
          </Button>
          <Pressable
            className="self-center pt-1"
            hitSlop={8}
            accessibilityRole="button"
            onPress={() => localVaultRef.current?.triggerShowHide(true)}
          >
            <Text className="text-muted-foreground text-sm underline">
              {profiles.length === 0 ? "Start without an account" : "New vault without an account"}
            </Text>
          </Pressable>
          <View className="flex-row items-center justify-center gap-1.5 pt-2">
            <ShieldCheck size={14} color={muted} />
            <Text className="text-muted-foreground text-xs">
              Your password never leaves this device
            </Text>
          </View>
        </View>
      </View>

      <SignInSheet
        ref={signInRef}
        onForgotPassword={(local, email) => {
          setRecoverLocal(local);
          recoverRef.current?.prefill(email);
          recoverRef.current?.triggerShowHide(true);
        }}
      />
      <RecoverSheet
        ref={recoverRef}
        local={recoverLocal}
        onSwitchToSignIn={(handOff) => {
          if (handOff) signInRef.current?.prefill(handOff);
          signInRef.current?.triggerShowHide(true);
        }}
      />
      <SignUpSheet
        ref={signUpRef}
        onSwitchToSignIn={(handOff) => {
          signInRef.current?.prefill(handOff);
          signInRef.current?.triggerShowHide(true);
        }}
      />
      <CreateLocalVaultSheet ref={localVaultRef} />
    </Screen>
  );
}
