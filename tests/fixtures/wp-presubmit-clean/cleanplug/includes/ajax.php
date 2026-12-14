<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

function cleanplug_ajax_delete() {
	check_ajax_referer( 'cleanplug_delete', 'nonce' );
	if ( ! current_user_can( 'delete_posts' ) ) {
		wp_die( esc_html__( 'Forbidden', 'cleanplug' ) );
	}
	global $wpdb;
	$wpdb->delete( $wpdb->posts, array( 'ID' => absint( $_POST['id'] ) ) );
}
add_action( 'wp_ajax_cleanplug_delete', 'cleanplug_ajax_delete' );
