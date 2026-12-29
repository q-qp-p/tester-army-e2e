package dev.e2e.benchmark.nativelab

import dev.e2e.benchmark.nativelab.compose.ComposeLabActivity
import dev.e2e.benchmark.nativelab.views.ViewsLabActivity
import expo.modules.kotlin.activityresult.AppContextActivityResultLauncher
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicBoolean

class NativeLabModule : Module() {
  private lateinit var screenLauncher: AppContextActivityResultLauncher<NativeScreenInput, Map<String, Any>>
  private val presenting = AtomicBoolean(false)

  override fun definition() = ModuleDefinition {
    Name("NativeLab")

    RegisterActivityContracts {
      screenLauncher = registerForActivityResult(NativeScreenContract()) { _, _ -> presenting.set(false) }
    }

    AsyncFunction("presentAsync") Coroutine { screen: String ->
      val activity = when (screen) {
        "compose" -> ComposeLabActivity::class.java
        "views" -> ViewsLabActivity::class.java
        else -> throw CodedException("ERR_UNKNOWN_NATIVE_SCREEN", "No native screen named $screen.", null)
      }
      if (!presenting.compareAndSet(false, true)) {
        throw CodedException("ERR_NATIVE_SCREEN_BUSY", "A native screen is already open.", null)
      }
      try {
        screenLauncher.launch(NativeScreenInput(activity.name))
      } finally {
        presenting.set(false)
      }
    }
  }
}
