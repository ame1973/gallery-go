# Container codec and package notices

GalleryGo's own source is provided under the repository's [MIT license](../../LICENSE),
also copied into the image as `/app/licenses/GALLERYGO-MIT.txt`.
The container also contains separately licensed Debian packages. Do not assume that
the entire image, its FFmpeg libraries, or an executable linked to those libraries
can be redistributed solely under the MIT license.

The Dockerfile's default FFmpeg packages are built from Debian's `ffmpeg` source
package, version `7:5.1.9-0+deb12u1`. The Debian copyright notice in the tested
image states that Debian's default FFmpeg binaries include GPL-licensed components
and are licensed under GPL version 2 or later. Other packages and dependencies can
have different terms. The exact installed package set and versions can change when
base images or package pins change.

The image retains Debian's package copyright notices at
`/usr/share/doc/<binary-package>/copyright` and common license texts under
`/usr/share/common-licenses/`. For example, inspect `libavcodec59`, `libavutil57`,
`libswscale6`, and `libwebp7`, as well as all their installed dependencies. The
following command lists the packages in a locally built image:

```sh
docker run --rm --network=none --entrypoint dpkg-query gallerygo:local \
  -W -f='${binary:Package}\t${source:Package}\t${Version}\n'
```

Before distributing an image or linked helper, review the licenses for the actual
package set and provide the notices and corresponding source, including applicable
Debian packaging and modifications, as required by their terms. Preserve the exact
binary and source package versions; arrange for the matching Debian source packages
to remain available even if a package repository later removes them. An image build
or this summary is not a legal compliance determination.

The test-only Go WebP decoder is used solely on generated fixtures; it is not a
production decoder or an alternative to the codec sandbox.
