import javax.inject.Inject
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.file.ProjectLayout
import org.gradle.api.logging.LogLevel
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.TaskAction
import org.gradle.process.ExecOperations

abstract class BuildTask @Inject constructor(
    private val execOperations: ExecOperations,
    private val projectLayout: ProjectLayout,
) : DefaultTask() {
    @Input
    var rootDirRel: String? = null
    @Input
    var target: String? = null
    @Input
    var release: Boolean? = null

    @TaskAction
    fun assemble() {
        val rootDirRel = rootDirRel ?: throw GradleException("rootDirRel cannot be null")
        val target = target ?: throw GradleException("target cannot be null")
        val release = release ?: throw GradleException("release cannot be null")
        val tauriRoot = projectLayout.projectDirectory.dir(rootDirRel)
        val tauriCli = tauriRoot.file("../node_modules/@tauri-apps/cli/tauri.js").asFile
        if (!tauriCli.isFile) {
            throw GradleException(
                "The locked project Tauri CLI is unavailable; run ./run.sh install-deps",
            )
        }
        val command = mutableListOf(
            "node",
            tauriCli.absolutePath,
            "android",
            "android-studio-script",
        )

        if (logger.isEnabled(LogLevel.DEBUG)) {
            command.add("-vv")
        } else if (logger.isEnabled(LogLevel.INFO)) {
            command.add("-v")
        }
        if (release) {
            command.add("--release")
        }
        command.addAll(listOf("--target", target))

        logger.lifecycle("Building native Rust library for Android target $target")
        execOperations.exec {
            workingDir(tauriRoot)
            commandLine(command)
        }.assertNormalExitValue()
        logger.lifecycle("Native Rust library ready; continuing Android packaging for $target")
    }
}
