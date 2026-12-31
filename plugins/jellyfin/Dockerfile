FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY Backspin.csproj ./
RUN dotnet restore
COPY *.cs config.html meta.json ./
RUN dotnet build -c Release --no-restore -o /out

FROM scratch AS package
COPY --from=build /out/Backspin.dll /src/meta.json /
