package dev.e2e.benchmark.nativelab

import android.app.Activity
import android.content.Context
import android.content.Intent
import expo.modules.kotlin.activityresult.AppContextActivityResultContract
import java.io.Serializable

internal data class NativeScreenInput(val activityClassName: String) : Serializable

internal class NativeScreenContract : AppContextActivityResultContract<NativeScreenInput, Map<String, Any>> {
  override fun createIntent(context: Context, input: NativeScreenInput): Intent =
    Intent().setClassName(context, input.activityClassName)

  override fun parseResult(input: NativeScreenInput, resultCode: Int, intent: Intent?): Map<String, Any> =
    NativeScreenResult.parse(intent)
}

internal object NativeScreenResult {
  private const val EXTRA_CLOSED_BY = "dev.e2e.benchmark.nativelab.CLOSED_BY"
  private const val EXTRA_VALUES = "dev.e2e.benchmark.nativelab.VALUES"

  fun finish(activity: Activity, closedBy: String, values: Map<String, String>) {
    val data = Intent()
      .putExtra(EXTRA_CLOSED_BY, closedBy)
      .putExtra(EXTRA_VALUES, HashMap(values))
    activity.setResult(Activity.RESULT_OK, data)
    activity.finish()
  }

  fun parse(intent: Intent?): Map<String, Any> {
    val closedBy = intent?.getStringExtra(EXTRA_CLOSED_BY) ?: "back"
    @Suppress("DEPRECATION", "UNCHECKED_CAST")
    val values = intent?.getSerializableExtra(EXTRA_VALUES) as? HashMap<String, String> ?: hashMapOf()
    return mapOf("closedBy" to closedBy, "values" to values)
  }
}
