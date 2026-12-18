#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>

namespace tl {
// Premultiplied BGRA for UpdateLayeredWindow. The bitmap is private to
// the overlay pump and only changes with DPI or the Windows app theme.
using Pixel32 = std::uint32_t;
inline Pixel32 opacity(Pixel32 pixel, double amount) {
    auto a = unsigned(std::round(std::clamp(amount,0.,1.) * 255));
    auto channel = [&](int shift) { return (((pixel >> shift & 255)*a+127)/255) << shift; };
    return channel(24) | channel(16) | channel(8) | channel(0);
}
inline Pixel32 over(Pixel32 top, Pixel32 bottom) {
    return top + opacity(bottom, 1. - (top >> 24)/255.);
}
inline Pixel32 pointerBlue(bool light) { return light ? 0xff2b55df : 0xff5b8cff; }

// MousePointer2 in the browser's 24-unit view box. Each small circular
// SVG arc is flattened once, with the sign selecting its sweep direction.
class PointerPath {
    struct Point { double x,y; };
    std::vector<Point> points{{3.688,3.037}};
    void arc(Point end, double radius) {
        auto start = points.back();
        double dx = end.x-start.x, dy = end.y-start.y;
        double k = std::copysign(std::sqrt(radius*radius/(dx*dx+dy*dy)-.25),radius);
        Point center{start.x+dx/2-dy*k,start.y+dy/2+dx*k};
        auto angle = std::atan2(start.y-center.y,start.x-center.x);
        auto sweep = 2*std::asin(std::hypot(dx,dy)/(2*radius));
        for (int i=1; i<12; ++i) {
            double t = angle + sweep*i/12;
            points.push_back({center.x+std::abs(radius)*std::cos(t),center.y+std::abs(radius)*std::sin(t)});
        }
        points.push_back(end);
    }
public:
    PointerPath() {
        arc({3.037,3.688},-.497);
        points.push_back({9.537,19.687});
        arc({10.484,19.625},-.501);
        points.push_back({12.053,13.542});
        arc({13.501,12.063},2);
        points.push_back({19.625,10.484});
        arc({19.688,9.537},-.5);
    }
    // Signed edge distance gives round joins and one physical pixel of AA.
    double distance(double x, double y) const {
        bool inside = false;
        double nearest = 1e6;
        auto a = points.back();
        for (auto b : points) {
            double u = b.x-a.x, v = b.y-a.y;
            double dx = x-a.x, dy = y-a.y;
            if ((a.y>y)!=(b.y>y) && dx < u*dy/v) inside = !inside;
            double t = std::clamp((dx*u+dy*v)/(u*u+v*v),0.,1.);
            dx -= t*u;
            dy -= t*v;
            nearest = std::min(nearest,dx*dx+dy*dy);
            a = b;
        }
        return (inside ? -1 : 1)*std::sqrt(nearest);
    }
};

struct PointerBitmap {
    int radius{};
    std::vector<Pixel32> pixels;
    PointerBitmap(unsigned dpi, bool light) : radius(int(std::round(36*dpi/96.))) {
        int side = radius*2;
        double scale = dpi/96.;
        pixels.resize(side*side);
        PointerPath path;
        auto fill = pointerBlue(light);
        auto rim = light ? 0xffffffffu : opacity(0xff18181b,.96);
        for (int y=0; y<side; ++y) for (int x=0; x<side; ++x) {
            double sx = (x+.5-radius)/scale+3.3, sy = (y+.5-radius)/scale+3.3;
            if (sx<0 || sy<0 || sx>23 || sy>23) continue;
            double d = path.distance(sx,sy)*scale;
            pixels[y*side+x] = over(opacity(fill,.5-d),opacity(rim,.5+1.6*scale-d));
        }
        // Blur the silhouette in two passes. Paint the shadow behind it.
        double sigma = 3*scale, total = 0;
        int extent = int(std::ceil(3*sigma)), offset = int(std::round(scale));
        std::vector<double> kernel, rows(side*side);
        for (int i=-extent; i<=extent; ++i) {
            kernel.push_back(std::exp(-i*i/(2*sigma*sigma)));
            total += kernel.back();
        }
        for (auto& w : kernel) w /= total;
        for (int y=0; y<side; ++y) for (int x=0; x<side; ++x)
            for (int i=std::max(-extent,-x); i<=std::min(extent,side-1-x); ++i)
                rows[y*side+x] += kernel[i+extent]*(pixels[y*side+x+i]>>24);
        for (int y=0; y<side; ++y) for (int x=0; x<side; ++x) {
            double alpha = 0;
            int row = y-offset;
            for (int i=std::max(-extent,-row); i<=std::min(extent,side-1-row); ++i)
                alpha += kernel[i+extent]*rows[(row+i)*side+x];
            auto& p = pixels[y*side+x];
            p = over(p,opacity(0xff000000,.45*alpha/255));
        }
    }
};

// Invert the time coordinate of the same cubic Bezier curves as AgentPointer.
inline double pointerEase(double time, double x1, double y1, double x2) {
    if (time <= 0 || time >= 1) return std::clamp(time,0.,1.);
    auto cubic = [](double t, double a, double b) {
        return t*(3*(1-t)*((1-t)*a+t*b)+t*t);
    };
    double lo=0, hi=1;
    for (int i=0; i<14; ++i) {
        auto mid = (lo+hi)/2;
        if (cubic(mid,x1,x2)<time) lo=mid;
        else hi=mid;
    }
    return cubic((lo+hi)/2,y1,1);
}

struct PointerPaint {
    PointerBitmap const* arrow;
    Pixel32 blue;
    double scale, alpha, ping;
    bool held;

    Pixel32 pixel(int x, int y) const {
        Pixel32 p{};
        if (held || ping < 1) {
            auto distance = std::hypot(x+.5,y+.5);
            auto coverage = [&](double radius) { return std::clamp(.5+radius*scale-distance,0.,1.); };
            if (held) p = opacity(blue,.70*coverage(10)-.60*coverage(8));
            else p = opacity(blue,.32*(1-ping)*coverage(10+14*ping));
        }
        if (arrow) {
            int r = arrow->radius;
            p = over(arrow->pixels[(y+r)*2*r+x+r],p);
        }
        return opacity(p,alpha);
    }
};
} // namespace tl
