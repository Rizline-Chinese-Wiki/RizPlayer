<?php

declare( strict_types = 1 );

namespace MediaWiki\Extension\RizPlayer\Rest;

use MediaWiki\Extension\RizPlayer\Hooks;
use MediaWiki\Http\HttpRequestFactory;
use MediaWiki\Rest\Response;
use MediaWiki\Rest\SimpleHandler;
use MediaWiki\Rest\Stream;
use Wikimedia\ParamValidator\ParamValidator;

/** Fallback for in-article preview when the browser cannot reach the public audio file. */
class PreviewAudioHandler extends SimpleHandler {
	private const MAX_BYTES = 20 * 1024 * 1024;
	private const CHUNK_BYTES = 512 * 1024;
	private const AUDIO_BASE = 'https://pan.rizwiki.cn/d/song/';

	public function __construct( private HttpRequestFactory $http ) {
	}

	public function run( string $name ): Response {
		if ( strlen( $name ) > 160 || !preg_match( '/\A[^\/\\\\.\x00-\x1f\x7f]+\z/u', $name )
			|| !Hooks::isMappedAudioName( $name )
		) {
			return $this->failure( 404, 'preview-audio-missing' );
		}
		$range = $this->readRange();
		if ( $range === null ) {
			return $this->failure( 416, 'preview-audio-range-invalid' );
		}
		$file = fopen( 'php://temp', 'w+b' );
		if ( $file === false ) {
			return $this->failure( 503, 'preview-audio-unavailable' );
		}

		// The bounded temporary stream is released with the response.
		$body = new Stream( $file );
		$url = self::AUDIO_BASE . rawurlencode( $name ) . '.mp3';
		for ( $redirect = 0; $redirect < 3; $redirect++ ) {
			ftruncate( $file, 0 );
			rewind( $file );
			$request = $this->http->create( $url, [ 'timeout' => 8, 'connectTimeout' => 3 ], __METHOD__ );
			$request->setHeader( 'Range', $range );
			$request->setCallback( static function ( $resource, $data ) use ( $file ): int {
				$length = strlen( $data );
				return ftell( $file ) + $length <= self::CHUNK_BYTES ? (int)fwrite( $file, $data ) : 0;
			} );
			$status = $request->execute();
			if ( $request->isRedirect() ) {
				$location = $request->getResponseHeader( 'Location' );
				if ( !$location || !self::isAudioHost( $location ) ) {
					break;
				}
				$url = $location;
				continue;
			}
			if ( in_array( $request->getStatus(), [ 404, 410 ], true ) ) {
				return $this->failure( 404, 'preview-audio-missing' );
			}
			$code = $request->getStatus();
			$type = strtolower( (string)$request->getResponseHeader( 'Content-Type' ) );
			$contentRange = (string)$request->getResponseHeader( 'Content-Range' );
			if ( !$status->isOK() || !in_array( $code, [ 200, 206 ], true ) || ftell( $file ) < 1 ||
				!( str_starts_with( $type, 'audio/' ) || str_starts_with( $type, 'application/octet-stream' ) )
			) {
				break;
			}
			$length = ftell( $file );
			if ( $code === 206 && ( !preg_match( '/\Abytes (\d+)-(\d+)\/(\d+)\z/', $contentRange, $rangeParts ) ||
				(int)$rangeParts[2] - (int)$rangeParts[1] + 1 !== $length || (int)$rangeParts[3] > self::MAX_BYTES )
			) {
				break;
			}
			rewind( $file );
			$response = $this->getResponseFactory()->create();
			$response->setStatus( $code );
			$response->setHeader( 'Content-Type', 'audio/mpeg' );
			$response->setHeader( 'Content-Length', (string)$length );
			$response->setHeader( 'Accept-Ranges', 'bytes' );
			$response->setHeader( 'Cache-Control', 'private, max-age=3600' );
			if ( $code === 206 ) {
				$response->setHeader( 'Content-Range', $contentRange );
			}
			$response->setBody( $body );
			return $response;
		}
		return $this->failure( 503, 'preview-audio-unavailable' );
	}

	private function readRange(): ?string {
		$range = trim( $this->getRequest()->getHeaderLine( 'Range' ) );
		if ( $range === '' ) {
			return 'bytes=0-' . ( self::CHUNK_BYTES - 1 );
		}
		if ( preg_match( '/\Abytes=-(\d{1,10})\z/', $range, $parts ) && (int)$parts[1] > 0 ) {
			return 'bytes=-' . min( (int)$parts[1], self::CHUNK_BYTES );
		}
		if ( !preg_match( '/\Abytes=(\d{1,10})-(\d{0,10})\z/', $range, $parts ) ) {
			return null;
		}
		$first = (int)$parts[1];
		$limit = $first + self::CHUNK_BYTES - 1;
		$last = $parts[2] === '' ? $limit : min( (int)$parts[2], $limit );
		return $first < self::MAX_BYTES && $last >= $first ? "bytes=$first-$last" : null;
	}

	private static function isAudioHost( string $url ): bool {
		$parts = parse_url( $url );
		$host = strtolower( $parts['host'] ?? '' );
		return ( $parts['scheme'] ?? '' ) === 'https'
			&& !isset( $parts['user'] ) && !isset( $parts['pass'] )
			&& ( $parts['port'] ?? 443 ) === 443
			&& ( $host === 'pan.rizwiki.cn' || str_ends_with( $host, '.cmecloud.cn' ) );
	}

	private function failure( int $status, string $code ): Response {
		$response = $this->getResponseFactory()->createJson( [ 'code' => $code ] );
		$response->setStatus( $status );
		$response->setHeader( 'Cache-Control', 'no-store' );
		return $response;
	}

	public function getParamSettings(): array {
		return [
			'name' => [
				self::PARAM_SOURCE => 'path',
				ParamValidator::PARAM_TYPE => 'string',
				ParamValidator::PARAM_REQUIRED => true,
			],
		];
	}

	public function needsWriteAccess(): bool {
		return false;
	}
}
