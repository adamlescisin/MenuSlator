"""
Regenerate PWA icons — run with: python3 generate-icons.py
Requires no external dependencies (pure Python stdlib).
"""
import struct, zlib, math

def create_png(size: int, filename: str) -> None:
    img = []
    for y in range(size):
        row = []
        for x in range(size):
            nx, ny = x / size, y / size
            r_corner = 0.218

            # Rounded-rect clip
            dx = max(r_corner - nx, 0, nx - (1 - r_corner))
            dy = max(r_corner - ny, 0, ny - (1 - r_corner))
            if dx * dx + dy * dy > r_corner * r_corner:
                row.extend([0, 0, 0, 0])
                continue

            t = (nx + ny) / 2
            br = int(0x1a + (0x0d - 0x1a) * t)
            bg = int(0x1a + (0x0d - 0x1a) * t)
            bb = int(0x3e + (0x1a - 0x3e) * t)
            pixel = [br, bg, bb, 255]

            ar = int(0x7c + (0xe9 - 0x7c) * t)
            ag = int(0x6a)
            ab = int(0xf7 + (0xdb - 0xf7) * t)

            # Lens
            dist = math.hypot(nx - 0.5, ny - 0.527)
            ring_w = 0.035
            if abs(dist - 0.160) < ring_w:
                b2 = 1 - abs(dist - 0.160) / ring_w
                pixel = [int(br*(1-b2)+ar*b2), int(bg*(1-b2)+ag*b2), int(bb*(1-b2)+ab*b2), 255]
            elif dist < 0.102:
                a2 = 0.55 if dist < 0.055 else 0.3
                pixel = [int(br*(1-a2)+ar*a2), int(bg*(1-a2)+ag*a2), int(bb*(1-a2)+ab*a2), 255]

            # Camera body stroke
            cx1, cy1, cx2, cy2 = 0.156, 0.312, 0.844, 0.781
            if cx1 <= nx <= cx2 and cy1 <= ny <= cy2:
                e = min((nx-cx1)/0.055, (cx2-nx)/0.055, (ny-cy1)/0.055, (cy2-ny)/0.055)
                if 0 < e < 1:
                    sa = min(1.0, (1-e)*3)
                    pixel = [int(pixel[0]*(1-sa)+ar*sa), int(pixel[1]*(1-sa)+ag*sa), int(pixel[2]*(1-sa)+ab*sa), 255]

            row.extend(pixel)
        img.append(row)

    def chunk(t, d):
        c = t + d
        return struct.pack('>I', len(d)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)

    raw = b''.join(b'\x00' + bytes(r) for r in img)
    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
           + chunk(b'IDAT', zlib.compress(raw, 9))
           + chunk(b'IEND', b''))

    with open(filename, 'wb') as f:
        f.write(png)
    print(f'✓ {filename}  ({len(png):,} bytes)')

if __name__ == '__main__':
    create_png(192, 'icons/icon-192.png')
    create_png(512, 'icons/icon-512.png')
    print('Done!')
