import Foundation
import CoreGraphics
import CoreVideo

@main
struct ChromaAtlasSmoke {
    static func rawLayouts() throws {
        for mode in [VideoColor.full, .fullAligned, .fullLuma] {
            for (width,height) in [(3,5),(65,49),(17,1365)] {
                let (ew,eh) = try mode.dimensions(width: width, height: height)
                let attrs: [CFString: Any] = [kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:]]
                var carrier: CVPixelBuffer?
                precondition(CVPixelBufferCreate(nil, ew, eh, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attrs as CFDictionary, &carrier) == kCVReturnSuccess)
                let input = carrier!
                CVPixelBufferLockBaseAddress(input, [])
                let yp = CVPixelBufferGetBaseAddressOfPlane(input,0)!.assumingMemoryBound(to: UInt8.self)
                let uv = CVPixelBufferGetBaseAddressOfPlane(input,1)!.assumingMemoryBound(to: UInt8.self)
                let ys = CVPixelBufferGetBytesPerRowOfPlane(input,0), us = CVPixelBufferGetBytesPerRowOfPlane(input,1)
                memset(yp,128,ys*eh); memset(uv,128,us*eh/2)
                let w = width+width%2, h = height+height%2, n = w*h
                let luma = mode.usesLumaPlanes(width: width, height: height)
                for y in 0..<h { for x in 0..<w {
                    let i=y*w+x, red=min(x,width-1)%2==0
                    let yi=i, ui=n+i, vi=2*n+i
                    yp[yi/ew*ys+yi%ew] = red ? 82:41
                    yp[ui/ew*ys+ui%ew] = red ? 90:240
                    if luma { yp[vi/ew*ys+vi%ew] = red ? 240:110 }
                    else { uv[i/ew*us+i%ew] = red ? 240:110 }
                }}
                CVPixelBufferUnlockBaseAddress(input, [])
                for cpu in [true,false] {
                    let output = try ChromaAtlas(softwareOnly: cpu).unpack(input, width: width, height: height, colorMode: mode)
                    CVPixelBufferLockBaseAddress(output,.readOnly)
                    let p=CVPixelBufferGetBaseAddress(output)!.assumingMemoryBound(to: UInt8.self)
                    let stride=CVPixelBufferGetBytesPerRow(output)
                    for y in 0..<height { for x in 0..<width {
                        let i=y*stride+x*4, r=Int(p[i+2]), b=Int(p[i])
                        precondition(x%2==0 ? r-b>180:b-r>180,"raw atlas \(mode) CPU=\(cpu) \(width)x\(height) \(x),\(y)")
                    }}
                    CVPixelBufferUnlockBaseAddress(output,.readOnly)
                }
            }
        }
    }
    static func main() throws {
        try rawLayouts()
        let input = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        let object = try JSONSerialization.jsonObject(with: input) as! [String: Any]
        let width = object["width"] as! Int, height = object["height"] as! Int
        let ew = object["encoded_width"] as! Int, eh = object["encoded_height"] as! Int
        let bytes = Data(base64Encoded: object["data"] as! String)!
        let mode = VideoColor(rawValue: object["color"] as? String ?? "444-atlas-v1")!
        let decoder = H264Decoder()
        let frame = try decoder.decodeFrame(bytes, streamID: 1, width: width, height: height,
            encodedWidth: ew, encodedHeight: eh, colorMode: mode)!
        precondition(frame.width == width && frame.height == height)
        let image = frame.image!
        var pixels = [UInt8](repeating: 0, count: width*height*4)
        pixels.withUnsafeMutableBytes { raw in
            let context = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8,
                bytesPerRow: width*4, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue)!
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        for y in 4..<height-4 { for x in 4..<width-4 {
            let i = (y*width+x)*4, blue = Int(pixels[i]), red = Int(pixels[i+2])
            precondition(x%2 == 0 ? red-blue > 180 : blue-red > 180,
                "single-pixel red/blue chroma lost at \(x),\(y): \(red),\(blue)")
        }}
        do {
            _ = try decoder.decodeFrame(bytes, streamID: 2, width: width, height: height,
                encodedWidth: ew, encodedHeight: eh, colorMode: .compatible)
            preconditionFailure("atlas accepted without explicit color mode")
        } catch VideoDecodeError.invalidFrame {}
        for mode in [VideoColor.full, .fullAligned, .fullLuma] {
            for (w,h) in [(1,1),(3,5),(1602,932),(2560,1440),(4096,1900),(1602,2049),(1920,4096)] {
                let (a,b) = try mode.dimensions(width: w, height: h)
                precondition(a <= 4096 && b <= 4096 && a*b <= 16_000_000)
                precondition(a*b >= 2*(w+w%2)*(h+h%2))
            }
        }
        let aligned = try VideoColor.fullAligned.dimensions(width: 2561, height: 1391)
        precondition(aligned.0 == 2562 && aligned.1 == 2784)
        let luma = try VideoColor.fullLuma.dimensions(width: 1536, height: 752)
        precondition(luma.0 == 1536 && luma.1 == 2256)
        for (w,h) in [(1,1365),(4096,1364),(2560,1440),(1602,2049)] {
            let a = try VideoColor.fullLuma.dimensions(width: w, height: h)
            let b = try VideoColor.fullAligned.dimensions(width: w, height: h)
            precondition(a == b)
        }
        precondition(VideoColor.negotiate(.full, capabilities: ["video.color.444-atlas-v3"]) == .fullLuma)
        precondition(VideoColor.negotiate(.full, capabilities: ["video.color.444-atlas-v2"]) == .fullAligned)
        precondition(VideoColor.negotiate(.full, capabilities: ["video.color.444-atlas-v1"]) == .full)
        precondition(VideoColor.negotiate(.full, capabilities: []) == .compatible)
        precondition(VideoColor.negotiate(.compatible, capabilities: ["video.color.444-atlas-v3"]) == .compatible)
        do {
            _ = try VideoColor.fullAligned.dimensions(width: 4095, height: 1953)
            preconditionFailure("padded atlas exceeds pixel budget")
        } catch VideoDecodeError.invalidFrame {}
        print("PASS: Windows H.264 atlas decoded and full-resolution red/blue chroma restored")
    }
}
