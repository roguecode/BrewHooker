# Builds the co-processor's firmware (ESP-Hosted's, the version the hub's build uses) here: network_adapter.rhc6 for
# the ESP32-C6, network_adapter_c5.rhc6 for the ESP32-C5 (on newer ESP32-P4-NANO boards). Each is a header (the magic
# "RHC6", the firmware's size and version) and the firmware, compressed (zlib). The hub's firmware carries them and puts
# the one for its co-processor on it when it runs an older one (main/c6.c). Run it after updating esp_hosted in
# main/idf_component.yml, from an ESP-IDF shell, for each:
#
#   python firmware/hub/c6/build.py esp32c6
#   python firmware/hub/c6/build.py esp32c5
import os
import shutil
import struct
import subprocess
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
HOSTED = os.path.join(HERE, '..', 'managed_components', 'espressif__esp_hosted')
WORK = os.path.join(HERE, 'build')
OUT = {'esp32c6': 'network_adapter.rhc6', 'esp32c5': 'network_adapter_c5.rhc6'}


def main(target: str) -> int:
    if target not in OUT:
        print(f'Which co-processor: {", ".join(OUT)}', file=sys.stderr)
        return 1
    if not os.path.isdir(os.path.join(HOSTED, 'slave')):
        print('Build the hub first (idf.py build in firmware/hub): it downloads esp_hosted.', file=sys.stderr)
        return 1
    shutil.rmtree(WORK, ignore_errors=True)
    for part in ('slave', 'common'):
        shutil.copytree(os.path.join(HOSTED, part), os.path.join(WORK, part))
    project = os.path.join(WORK, 'slave')
    # Settings for one co-processor only, when there are some (sdkconfig.hub.<target>).
    extra = [os.path.join(HERE, f'sdkconfig.hub.{target}')] if os.path.exists(os.path.join(HERE, f'sdkconfig.hub.{target}')) else []
    defaults = ';'.join(['sdkconfig.defaults', 'sdkconfig.ci.sdio', os.path.join(HERE, 'sdkconfig.hub'), *extra])
    idf = [sys.executable, os.path.join(os.environ['IDF_PATH'], 'tools', 'idf.py'), f'-DSDKCONFIG_DEFAULTS={defaults}']
    subprocess.run([*idf, 'set-target', target], cwd=project, check=True)
    subprocess.run([*idf, 'build'], cwd=project, check=True)
    pack(os.path.join(project, 'build', 'network_adapter.bin'), os.path.join(HERE, OUT[target]))
    print(f'firmware/hub/c6/{OUT[target]} updated')
    return 0


def pack(src: str, dest: str) -> None:
    with open(src, 'rb') as f:
        image = f.read()
    # The app description follows the image header (24 bytes) and the first segment's header (8): its version at 16.
    desc = 24 + 8
    if image[0] != 0xE9 or struct.unpack_from('<I', image, desc)[0] != 0xABCD5432:
        raise SystemExit(f'{src} is not an ESP-IDF app image')
    version = image[desc + 16 : desc + 48].split(b'\0')[0]
    with open(dest, 'wb') as f:
        f.write(b'RHC6' + struct.pack('<I', len(image)) + version.ljust(32, b'\0') + zlib.compress(image, 9))


if __name__ == '__main__':
    if len(sys.argv) == 3:
        pack(sys.argv[1], sys.argv[2])
        sys.exit(0)
    sys.exit(main(sys.argv[1] if len(sys.argv) == 2 else 'esp32c6'))
