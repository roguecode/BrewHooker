# Builds the ESP32-C6's firmware (ESP-Hosted's co-processor firmware, the version the hub's build uses) into
# network_adapter.bin here. The hub's firmware carries it and puts it on the C6 when the C6 runs an older one
# (main/c6.c). Run it after updating esp_hosted in main/idf_component.yml, from an ESP-IDF shell:
#
#   python firmware/hub/c6/build.py
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HOSTED = os.path.join(HERE, '..', 'managed_components', 'espressif__esp_hosted')
WORK = os.path.join(HERE, 'build')


def main() -> int:
    if not os.path.isdir(os.path.join(HOSTED, 'slave')):
        print('Build the hub first (idf.py build in firmware/hub): it downloads esp_hosted.', file=sys.stderr)
        return 1
    shutil.rmtree(WORK, ignore_errors=True)
    for part in ('slave', 'common'):
        shutil.copytree(os.path.join(HOSTED, part), os.path.join(WORK, part))
    project = os.path.join(WORK, 'slave')
    defaults = ';'.join(['sdkconfig.defaults', 'sdkconfig.ci.sdio', os.path.join(HERE, 'sdkconfig.hub')])
    idf = [sys.executable, os.path.join(os.environ['IDF_PATH'], 'tools', 'idf.py'), f'-DSDKCONFIG_DEFAULTS={defaults}']
    subprocess.run([*idf, 'set-target', 'esp32c6'], cwd=project, check=True)
    subprocess.run([*idf, 'build'], cwd=project, check=True)
    shutil.copyfile(os.path.join(project, 'build', 'network_adapter.bin'), os.path.join(HERE, 'network_adapter.bin'))
    print('firmware/hub/c6/network_adapter.bin updated')
    return 0


if __name__ == '__main__':
    sys.exit(main())
