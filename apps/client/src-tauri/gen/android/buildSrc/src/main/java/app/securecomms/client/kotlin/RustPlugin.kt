import com.android.build.api.dsl.ApplicationExtension
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.Plugin
import org.gradle.api.Project
import org.gradle.kotlin.dsl.configure

private const val TASK_GROUP = "rust"

open class Config {
    lateinit var rootDirRel: String
}

class RustPlugin : Plugin<Project> {
    private lateinit var config: Config

    override fun apply(project: Project) = with(project) {
        config = extensions.create("rust", Config::class.java)

        val defaultAbiList = listOf("arm64-v8a", "armeabi-v7a", "x86", "x86_64")
        val abiList = csvProperty("abiList", defaultAbiList)

        val defaultArchList = listOf("arm64", "arm", "x86", "x86_64")
        val archList = csvProperty("archList", defaultArchList)
        val targetsList = csvProperty(
            "targetList",
            listOf("aarch64", "armv7", "i686", "x86_64"),
        )

        if (archList.size != targetsList.size) {
            throw GradleException(
                "archList and targetList must contain the same number of entries",
            )
        }

        extensions.configure<ApplicationExtension> {
            @Suppress("UnstableApiUsage")
            flavorDimensions.add("abi")
            productFlavors {
                create("universal") {
                    dimension = "abi"
                    ndk {
                        abiFilters += abiList
                    }
                }
                defaultArchList.forEachIndexed { index, arch ->
                    create(arch) {
                        dimension = "abi"
                        ndk {
                            abiFilters.add(defaultAbiList[index])
                        }
                    }
                }
            }
        }

        afterEvaluate {
            for (profile in listOf("debug", "release")) {
                val profileCapitalized = profile.replaceFirstChar { it.uppercase() }
                val buildTask = tasks.register(
                    "rustBuildUniversal$profileCapitalized",
                    DefaultTask::class.java,
                ) {
                    group = TASK_GROUP
                    description = "Build dynamic library in $profile mode for all targets"
                }

                tasks.named("mergeUniversal${profileCapitalized}JniLibFolders").configure {
                    dependsOn(buildTask)
                }

                for (targetPair in targetsList.withIndex()) {
                    val targetName = targetPair.value
                    val targetArch = archList[targetPair.index]
                    val targetArchCapitalized = targetArch.replaceFirstChar { it.uppercase() }
                    val targetBuildTask = tasks.register(
                        "rustBuild$targetArchCapitalized$profileCapitalized",
                        BuildTask::class.java,
                    ) {
                        group = TASK_GROUP
                        description = "Build dynamic library in $profile mode for $targetArch"
                        rootDirRel = config.rootDirRel
                        target = targetName
                        release = profile == "release"
                    }

                    buildTask.configure {
                        dependsOn(targetBuildTask)
                    }
                    tasks.named(
                        "merge$targetArchCapitalized${profileCapitalized}JniLibFolders",
                    ).configure {
                        dependsOn(targetBuildTask)
                    }
                }
            }
        }
    }

    private fun Project.csvProperty(name: String, fallback: List<String>): List<String> {
        val configured = (findProperty(name) as? String)
            ?.split(',')
            ?.map { it.trim() }
            ?.filter { it.isNotEmpty() }
        return configured?.takeIf { it.isNotEmpty() } ?: fallback
    }
}
