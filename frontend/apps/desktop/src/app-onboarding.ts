export type OnboardingStep = 'welcome' | 'profile' | 'vault' | 'recovery' | 'ready' | 'existing' | 'import'

export interface ImageData {
  base64: string
  type: string
  name: string
  size: number
}

export interface OnboardingFormData {
  name: string
  icon?: ImageData
}

export interface OnboardingState {
  hasCompletedOnboarding: boolean
  hasSkippedOnboarding: boolean
  currentStep: OnboardingStep
  formData: OnboardingFormData
  initialAccountIdCount: number
}

declare global {
  interface Window {
    onboarding: {
      getState: () => OnboardingState
      setCompleted: (value: boolean) => void
      setSkipped: (value: boolean) => void
      setStep: (step: OnboardingStep) => void
      setFormData: (data: Partial<OnboardingFormData>) => void
      resetState: () => void
      setInitialAccountIdCount: (count: number) => void
    }
  }
}
