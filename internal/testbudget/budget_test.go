package testbudget

import "testing"

func TestLargeTestsRequireExplicitOptIn(t *testing.T) {
	for _, value := range []string{"", "0", "true", "yes", "01"} {
		t.Run("disabled="+value, func(t *testing.T) {
			t.Setenv(largeEnvironment, value)
			if LargeEnabled() {
				t.Fatalf("large tests enabled by %q", value)
			}
		})
	}
	t.Run("explicit opt-in", func(t *testing.T) {
		t.Setenv(largeEnvironment, "1")
		if LargeEnabled() == testing.Short() {
			t.Fatal("large-test opt-in did not respect short mode")
		}
	})
}
