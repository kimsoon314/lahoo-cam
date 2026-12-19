# 라후캠 (LahooCam)

네 가지 감성 색감을 실시간으로 담는 모바일 카메라 웹앱(PWA). WebGL 셰이더와 3D LUT로 카메라 영상에 바로 색감을 입히고, 찍는 즉시 고화질 JPEG로 저장한다.

👉 **https://kimsoon314.github.io/lahoo-cam/**

## 기능

- **실시간 뷰파인더** — 후면 카메라 기본 실행, 전·후면 전환
- **색감 4종 + 원본** — `파스텔 데이`, `웜 브런치`, `프레시 그린`, `필름 97`
  - 각 색감 뒤에 32×32×32 3D LUT(1024×32 스트립 PNG)가 들어 있고, 셰이더에서 `mix(원본, LUT, 농도)`로 섞는다
- **농도 슬라이더** — 0~100%, 기본값 30%
- **줌** — 프리뷰 아래 `1x` / `2x` / `3x` 버튼과 두 손가락 핀치(1.0x~4.0x, 기기 하드웨어 줌이 더 넓으면 그 최대치까지).
  하드웨어 줌(`applyConstraints({ advanced: [{ zoom }] })`)을 먼저 쓰고, 지원하지 않거나 부족한 만큼은 WebGL `coverMapping` 디지털 줌으로 채워 미리보기와 저장 사진이 같은 배율이 된다. 전·후면 전환 시 1x 로 초기화.
- **비율** — `4:5`(기본), `9:16`, `1:1`, `3:4` (모두 세로 비율)
- **촬영 즉시 저장** — 카메라 실제 해상도의 가운데 크롭으로 렌더링해 JPEG 0.95로 저장 (`lahoocam_YYYYMMDD_HHMMSS.jpg`)
- **최근 촬영** — 하단 썸네일을 탭하면 크게 보고 다시 저장하거나 공유(Web Share API)
- **앨범 사진에 입히기** — 갤러리 사진을 불러와 같은 색감·농도로 저장
- **PWA** — 홈 화면에 추가하면 네이티브 카메라처럼 실행, 오프라인 지원(service worker)

## 구성

```
index.html · app.css · app.js      앱
luts/*.png                         색감 3D LUT (32³, 1024×32 스트립)
manifest.webmanifest · sw.js       PWA
icons/                             앱 아이콘
```

### LUT 형식

`luts/*.png` 는 1024×32 RGB 스트립이다. 파란색(blue) 축으로 32장의 32×32 타일이 가로로 붙어 있고,
타일 안의 `(x, y)` 가 각각 입력의 red / green 격자점(0~31)에 해당한다.

```
px = b * 32 + r,   py = g
값 = 입력 (r/31, g/31, b/31) 을 필터에 통과시킨 색 (sRGB 8-bit)
```

셰이더(`app.js`)에서는 `slice0·slice1` 두 장을 하드웨어 bilinear로 읽고 blue 축은 직접 보간한다.

## 개발 메모

- 카메라는 HTTPS(또는 localhost)에서만 열린다.
- `navigator.mediaDevices.getUserMedia` → `requestVideoFrameCallback` 마다 프레임을 WebGL 텍스처로 올려 그린다.
- 촬영·앨범 저장 모두 같은 오프스크린 렌더러(`preserveDrawingBuffer: true`)를 써서 미리보기와 결과가 일치한다.
- 줌 상태 전체 배율 = `hwZoom`(적용된 하드웨어 배율) × `digitalZoom = targetZoom / hwZoom`. 디지털 줌은 셰이더가 아니라 `coverMapping` 의 크롭(`scale`/`offset`)을 가운데 기준으로 줄여 적용하므로 촬영 크롭도 같은 값을 나눠 쓴다.
- service worker 캐시 이름(`lahoocam-v2`)을 올리고 문서 요청은 네트워크 우선으로 처리해 새 배포가 새로고침에서 바로 반영된다.
